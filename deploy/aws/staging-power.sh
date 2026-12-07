#!/usr/bin/env bash
# TINA AWS Staging power manager (sleep / sleep-heavy / wake / wake-lite / status)
# Discovers account-specific resources without changing the resource definitions.
set -euo pipefail

PROFILE="${AWS_PROFILE:-tina-new}"
REGION="${AWS_REGION:-us-east-1}"
EXPECTED_ACCOUNT="${TINA_AWS_ACCOUNT_ID:-}"
CLUSTER=""
RDS_ID=""
STAGE_URL=""

aws_cmd() {
  aws --profile "$PROFILE" --region "$REGION" --no-cli-pager "$@"
}

stack_output() {
  local stack="$1" key="$2" value
  value="$(aws_cmd cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$key'].OutputValue | [0]" --output text)"
  [[ -n "$value" && "$value" != None ]] || { echo "Missing $stack output: $key" >&2; return 1; }
  printf '%s\n' "$value"
}

stack_resource() {
  local stack="$1" logical_id="$2" value
  value="$(aws_cmd cloudformation describe-stack-resource --stack-name "$stack" \
    --logical-resource-id "$logical_id" --query 'StackResourceDetail.PhysicalResourceId' --output text)"
  [[ -n "$value" && "$value" != None ]] || { echo "Missing $stack resource: $logical_id" >&2; return 1; }
  printf '%s\n' "$value"
}

discover() {
  local account
  account="$(aws_cmd sts get-caller-identity --query Account --output text)"
  if [[ "$cmd" != status && ! "$EXPECTED_ACCOUNT" =~ ^[0-9]{12}$ ]]; then
    echo 'Set TINA_AWS_ACCOUNT_ID to the destination account ID before changing power state.' >&2
    exit 1
  fi
  if [[ -n "$EXPECTED_ACCOUNT" && "$account" != "$EXPECTED_ACCOUNT" ]]; then
    echo "AWS profile $PROFILE does not match the expected account." >&2
    exit 1
  fi
  echo "AWS profile: $PROFILE (account ending in ${account: -4})"
  CLUSTER="$(stack_output tina-foundation ClusterName)"
  RDS_ID="$(stack_resource tina-staging-datastores Postgres)"
  STAGE_URL="$(stack_output tina-staging-terminal StageUrl)"
  VIEGEM_SERVICE="$(stack_output tina-staging-viegem ServiceName)"
  VOICE_SERVICE="$(stack_output tina-staging-voice ServiceName)"
  HEAVY_SPEECH_SERVICES=("$VIEGEM_SERVICE" "$VOICE_SERVICE")
  local proxy runtime core agent terminal reach flows mailbox mcp gateway_targets terminal_targets
  proxy="$(stack_output tina-staging-workspace-s3 EgressProxyServiceName)"
  runtime="$(stack_output tina-staging-runtime RuntimeServiceName)"
  core="$(stack_output tina-staging-core ServiceName)"
  agent="$(stack_output tina-staging-agent-api ServiceName)"
  terminal="$(stack_output tina-staging-terminal TerminalServiceName)"
  reach="$(stack_output tina-staging-agent-reach ServiceName)"
  flows="$(stack_output tina-staging-flows ServiceName)"
  mailbox="$(stack_output tina-staging-flows MailboxServiceName)"
  mcp="$(stack_output tina-staging-mcp ServiceName)"
  gateway_targets="$(stack_output tina-staging-mcp GatewayTargetGroupArn)"
  terminal_targets="$(stack_output tina-staging-terminal TargetGroupArn)"
  CORE_SERVICES=("$proxy" "$runtime" "$core")
  APP_SERVICES=("$agent" "$terminal" "$reach" "$flows" "$mailbox" "$mcp")
  ALL_SERVICES=("${CORE_SERVICES[@]}" "${APP_SERVICES[@]}" "${HEAVY_SPEECH_SERVICES[@]}")
  ALB_TARGET_GROUPS=("$gateway_targets" "$terminal_targets")
}

usage() {
  cat <<'EOF'
Usage: deploy/aws/staging-power.sh <command> [--keep-rds]

Commands:
  status       Show running/desired counts for all 11 ECS services, container/ALB health, ephemeral tasks, and RDS state.
  sleep        Scale all 11 ECS services to 0, wait for them to stop, and stop RDS (unless --keep-rds).
  sleep-heavy  Scale only heavy speech services (VieGem + Voice) to 0; keep web/chat/wiki live.
  wake         Start RDS (if stopped), restore all 11 ECS services to their CloudFormation desired counts, wait until stable, and verify health.
  wake-lite    Start RDS (if stopped), wake 9 web/agent services (leave VieGem + Voice unchanged), wait until stable, and verify health.
EOF
}

cfn_desired_count() {
  local stack="$1" fallback="$2" val=""
  val="$(aws_cmd cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Parameters[?ParameterKey=='DesiredCount'].ParameterValue | [0]" \
    --output text 2>/dev/null || true)"
  if [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "$val"
  else
    echo "$fallback"
  fi
}

desired_count_for() {
  local svc="$1"
  case "$svc" in
    "$VIEGEM_SERVICE")
      if [[ -n "${TINA_VIEGEM_DESIRED:-}" ]]; then
        echo "$TINA_VIEGEM_DESIRED"
      else
        cfn_desired_count "tina-staging-viegem" 1
      fi
      ;;
    "$VOICE_SERVICE")
      if [[ -n "${TINA_VOICE_DESIRED:-}" ]]; then
        echo "$TINA_VOICE_DESIRED"
      else
        cfn_desired_count "tina-staging-voice" 1
      fi
      ;;
    *)
      echo 1
      ;;
  esac
}

scale_list() {
  local count="$1"
  shift
  for svc in "$@"; do
    local target="$count"
    if [[ "$count" == "restore" ]]; then
      target="$(desired_count_for "$svc")"
    fi
    printf "  %-62s -> desired=%s\n" "$svc" "$target"
    aws_cmd ecs update-service --cluster "$CLUSTER" --service "$svc" --desired-count "$target" >/dev/null
  done
}

check_container_health() {
  echo "== Container Health (Running Tasks) =="
  local task_arns
  task_arns="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --desired-status RUNNING --query "taskArns[]" --output text)"
  if [[ -z "$task_arns" || "$task_arns" == "None" ]]; then
    echo "  No running tasks."
    return
  fi
  local py_cmd="python3"
  if ! command -v python3 >/dev/null 2>&1 || ! python3 -c 'import sys' >/dev/null 2>&1; then
    py_cmd="python"
  fi
  # shellcheck disable=SC2086
  aws_cmd ecs describe-tasks --cluster "$CLUSTER" --tasks $task_arns --output json | "$py_cmd" -c '
import json, sys
tasks = json.load(sys.stdin).get("tasks", [])
issues = []
for t in sorted(tasks, key=lambda x: x.get("group", "")):
    grp = t.get("group", "").replace("service:", "")
    parts = []
    for c in t.get("containers", []):
        name = c.get("name", "?")
        st = c.get("lastStatus", "?")
        hl = c.get("healthStatus", "UNKNOWN")
        ex = c.get("exitCode")
        if st == "STOPPED" and ex == 0:
            continue  # one-shot init container succeeded cleanly
        state_label = hl if hl != "UNKNOWN" else st
        tag = f"{name}:{state_label}"
        if ex not in (None, 0):
            tag += f"(exit={ex})"
            issues.append(f"{grp} -> {name} exited with code {ex}")
        elif hl == "UNHEALTHY":
            issues.append(f"{grp} -> {name} is UNHEALTHY")
        parts.append(tag)
    joined = ", ".join(parts)
    print(f"  {grp:<62} [{joined}]")
if issues:
    print("  WARNINGS:")
    for item in issues:
        print(f"    ! {item}")
'
}

check_alb_health() {
  echo "== ALB Target Group Health =="
  local tg_arn tg_name
  for tg_arn in "${ALB_TARGET_GROUPS[@]}"; do
    tg_name="${tg_arn##*targetgroup/}"
    tg_name="${tg_name%%/*}"
    local summary
    summary="$(aws_cmd elbv2 describe-target-health --target-group-arn "$tg_arn" \
      --query "TargetHealthDescriptions[].join(':', [Target.Id, to_string(Target.Port), TargetHealth.State])" \
      --output text)"
    printf "  %-30s -> %s\n" "$tg_name" "${summary:-no targets registered}"
  done
}

show_status() {
  echo "== ECS Services ($CLUSTER, $REGION) =="
  aws_cmd ecs describe-services --cluster "$CLUSTER" --services "${CORE_SERVICES[@]}" "${APP_SERVICES[@]}" \
    --query "services[].{Service:serviceName,Desired:desiredCount,Running:runningCount,Pending:pendingCount,Status:status}" \
    --output table
  aws_cmd ecs describe-services --cluster "$CLUSTER" --services "${HEAVY_SPEECH_SERVICES[@]}" \
    --query "services[].{Service:serviceName,Desired:desiredCount,Running:runningCount,Pending:pendingCount,Status:status}" \
    --output table

  check_container_health
  check_alb_health

  echo "== Active Ephemeral Tasks =="
  local ws_tasks nova_tasks bot_tasks
  ws_tasks="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --family tina-staging-ws-ephemeral --desired-status RUNNING --query "length(taskArns)" --output text)"
  nova_tasks="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --family tina-staging-ws-nova --desired-status RUNNING --query "length(taskArns)" --output text)"
  bot_tasks="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --family tina-staging-bot --desired-status RUNNING --query "length(taskArns)" --output text)"
  echo "  ws-ephemeral: ${ws_tasks} | ws-nova: ${nova_tasks} | meeting-bot: ${bot_tasks}"

  echo "== RDS PostgreSQL ($RDS_ID) =="
  aws_cmd rds describe-db-instances --db-instance-identifier "$RDS_ID" \
    --query "DBInstances[0].{Id:DBInstanceIdentifier,Class:DBInstanceClass,Status:DBInstanceStatus}" \
    --output table
}

require_idle() {
  local family tasks
  for family in tina-staging-ws-ephemeral tina-staging-ws-nova tina-staging-bot; do
    tasks="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --family "$family" \
      --desired-status RUNNING --query 'length(taskArns)' --output text)"
    if [[ "$tasks" != 0 ]]; then
      echo "Finish the active $family tasks before putting TINA to sleep." >&2
      return 1
    fi
  done
}

wait_for_app_services() {
  aws_cmd ecs wait services-stable --cluster "$CLUSTER" --services "${CORE_SERVICES[@]}" "${APP_SERVICES[@]}"
  aws_cmd ecs wait services-stable --cluster "$CLUSTER" --services "${HEAVY_SPEECH_SERVICES[@]}"
}

ensure_rds_started() {
  local status
  status="$(aws_cmd rds describe-db-instances --db-instance-identifier "$RDS_ID" --query "DBInstances[0].DBInstanceStatus" --output text)"
  echo "== RDS status: $status =="
  case "$status" in
    available)
      return 0
      ;;
    stopped)
      echo "  Starting RDS $RDS_ID..."
      aws_cmd rds start-db-instance --db-instance-identifier "$RDS_ID" >/dev/null
      echo "  Waiting for RDS to become available (usually 2-4 min)..."
      aws_cmd rds wait db-instance-available --db-instance-identifier "$RDS_ID"
      ;;
    starting|configuring-enhanced-monitoring|backing-up|modifying|rebooting|maintenance|upgrading|storage-optimization|renaming|resetting-master-credentials)
      echo "  Waiting for RDS transition ('$status') to finish and become available..."
      aws_cmd rds wait db-instance-available --db-instance-identifier "$RDS_ID"
      ;;
    *)
      echo "  WARNING: RDS is currently '$status' — wait until available before waking services." >&2
      exit 1
      ;;
  esac
}

stop_rds_if_available() {
  local status
  status="$(aws_cmd rds describe-db-instances --db-instance-identifier "$RDS_ID" --query "DBInstances[0].DBInstanceStatus" --output text)"
  if [[ "$status" == "available" ]]; then
    echo "== Stopping RDS $RDS_ID (AWS auto-restarts after 7 days) =="
    aws_cmd rds stop-db-instance --db-instance-identifier "$RDS_ID" >/dev/null
  else
    echo "== RDS $RDS_ID is '$status' — skipping stop =="
  fi
}

verify_services() {
  local include_heavy="$1"
  echo "== Waiting for Core + App services (9) to stabilize =="
  # AWS ECS wait services-stable accepts at most 10 services per call.
  aws_cmd ecs wait services-stable --cluster "$CLUSTER" --services "${CORE_SERVICES[@]}" "${APP_SERVICES[@]}"
  if [[ "$include_heavy" == "true" ]]; then
    echo "== Waiting for Heavy Speech services (VieGem + Voice) to stabilize =="
    aws_cmd ecs wait services-stable --cluster "$CLUSTER" --services "${HEAVY_SPEECH_SERVICES[@]}"
  fi
  local root_code auth_code
  root_code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "${STAGE_URL}/")"
  auth_code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "${STAGE_URL}/api/auth/me")"
  echo "== Edge health check: GET ${STAGE_URL}/ -> ${root_code} | /api/auth/me -> ${auth_code} =="
  [[ "$root_code" == 200 && "$auth_code" == 401 ]] || {
    echo 'TINA web health check did not return the expected responses.' >&2
    return 1
  }
}

cmd="${1:-}"
keep_rds="false"
if [[ "${2:-}" == "--keep-rds" ]]; then
  keep_rds="true"
fi

case "$cmd" in
  status|sleep|sleep-heavy|wake|wake-lite) discover ;;
  *) usage; exit 1 ;;
esac

case "$cmd" in
  status)
    show_status
    ;;
  sleep)
    require_idle
    echo "== Scaling all 11 ECS services to 0 =="
    scale_list 0 "${ALL_SERVICES[@]}"
    wait_for_app_services
    if [[ "$keep_rds" == "false" ]]; then
      stop_rds_if_available
    else
      echo "== Keeping RDS running (--keep-rds) =="
    fi
    echo "Sleep requested. Run '$0 wake' before using TINA again."
    ;;
  sleep-heavy)
    require_idle
    echo "== Scaling heavy speech services (VieGem + Voice) to 0 =="
    scale_list 0 "${HEAVY_SPEECH_SERVICES[@]}"
    echo "Heavy speech services stopped (saves ~50% Fargate cost). Web/Agent/Wiki remain online."
    ;;
  wake)
    ensure_rds_started
    echo "== Waking core services =="
    scale_list restore "${CORE_SERVICES[@]}"
    echo "== Waking app + heavy speech services =="
    scale_list restore "${APP_SERVICES[@]}" "${HEAVY_SPEECH_SERVICES[@]}"
    verify_services true
    show_status
    ;;
  wake-lite)
    ensure_rds_started
    echo "== Waking core + app services (leaving VieGem + Voice unchanged) =="
    scale_list restore "${CORE_SERVICES[@]}" "${APP_SERVICES[@]}"
    verify_services false
    show_status
    ;;
  *)
    usage
    exit 1
    ;;
esac
