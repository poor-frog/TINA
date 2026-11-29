#!/usr/bin/env bash
# TINA AWS Staging power manager (sleep / sleep-heavy / wake / wake-lite / status)
# Cuts Fargate + RDS compute costs by ~70-85% when not actively developing or demoing.
set -euo pipefail

PROFILE="${AWS_PROFILE:-tina}"
REGION="${AWS_REGION:-us-east-1}"
CLUSTER="${TINA_ECS_CLUSTER:-tina-foundation-ecs}"
RDS_ID="${TINA_RDS_ID:-tina-staging-datastores-postgres-spq5zinq2xpt}"
STAGE_URL="${TINA_STAGE_URL:-https://meettina.site}"
VIEGEM_SERVICE="tina-staging-viegem-Worker-nut0O2V84HHi"
VOICE_SERVICE="tina-staging-voice-Voice-EupmDBNUiPdR"

CORE_SERVICES=(
  "tina-staging-workspace-s3-EgressProxyService-s0ihtPvdiwuy"
  "tina-staging-runtime-RuntimeService-Kr54KSaE2MBt"
  "tina-staging-core-CoreService-T35xZMVtCjVY"
)

APP_SERVICES=(
  "tina-staging-agent-api-AgentApi-oonumHoasGVD"
  "tina-staging-terminal-TerminalService-H2dZpi6pYvyl"
  "tina-staging-agent-reach-AgentReach-MUL0sRjnrIdD"
  "tina-staging-flows-Service-WQRXwCLllb5T"
  "tina-staging-flows-MailboxService-ufA7pkpOokDE"
  "tina-staging-mcp-Mcp-UgUIUOWAvf0V"
)

HEAVY_SPEECH_SERVICES=(
  "$VIEGEM_SERVICE"
  "$VOICE_SERVICE"
)

ALL_SERVICES=("${CORE_SERVICES[@]}" "${APP_SERVICES[@]}" "${HEAVY_SPEECH_SERVICES[@]}")

ALB_TARGET_GROUPS=(
  "tina-s-Gatew-N466SHIRPQXJ"
  "tina-s-Termi-GL2OUZ6IXAZD"
)

aws_cmd() {
  aws --profile "$PROFILE" --region "$REGION" "$@"
}

usage() {
  cat <<'EOF'
Usage: deploy/aws/staging-power.sh <command> [--keep-rds]

Commands:
  status       Show running/desired counts for all 11 ECS services, container/ALB health, ephemeral tasks, and RDS state.
  sleep        Scale all 11 ECS services to 0, stop idle ephemeral workspace tasks, and stop RDS (unless --keep-rds).
  sleep-heavy  Scale only heavy speech services (VieGem + Voice) to 0; keep web/chat/wiki live.
  wake         Start RDS (if stopped), restore all 11 ECS services to their CloudFormation desired counts, wait until stable, and verify health.
  wake-lite    Start RDS (if stopped), wake 9 web/agent services (leave VieGem + Voice at 0), wait until stable, and verify health.
EOF
}

cfn_desired_count() {
  local stack="$1" fallback="$2" val=""
  val="$(aws_cmd cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Parameters[?ParameterKey=='DesiredCount'].ParameterValue | [0]" \
    --output text 2>/dev/null || true)"
  if [[ "$val" =~ ^[0-9]+$ && "$val" -gt 0 ]]; then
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
        cfn_desired_count "tina-staging-viegem" 2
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
  # shellcheck disable=SC2086
  aws_cmd ecs describe-tasks --cluster "$CLUSTER" --tasks $task_arns --output json | python3 -c '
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
  for tg_name in "${ALB_TARGET_GROUPS[@]}"; do
    local tg_arn
    tg_arn="$(aws_cmd elbv2 describe-target-groups --names "$tg_name" --query "TargetGroups[0].TargetGroupArn" --output text 2>/dev/null || true)"
    if [[ -z "$tg_arn" || "$tg_arn" == "None" ]]; then
      printf "  %-30s -> not found\n" "$tg_name"
      continue
    fi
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

stop_ephemeral_tasks() {
  for fam in tina-staging-ws-ephemeral tina-staging-ws-nova; do
    local arns
    arns="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --family "$fam" --desired-status RUNNING --query "taskArns[]" --output text)"
    for arn in $arns; do
      if [[ -n "$arn" && "$arn" != "None" ]]; then
        echo "  Stopping ephemeral task $arn"
        aws_cmd ecs stop-task --cluster "$CLUSTER" --task "$arn" --reason "staging-power sleep" >/dev/null
      fi
    done
  done
  local active_bots
  active_bots="$(aws_cmd ecs list-tasks --cluster "$CLUSTER" --family tina-staging-bot --desired-status RUNNING --query "length(taskArns)" --output text)"
  if [[ "$active_bots" =~ ^[0-9]+$ && "$active_bots" -gt 0 ]]; then
    echo "  NOTE: ${active_bots} active tina-staging-bot task(s) left running (leave live meetings manually if needed)."
  fi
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
  root_code="$(curl -sS -o /dev/null -w '%{http_code}' "${STAGE_URL}/")"
  auth_code="$(curl -sS -o /dev/null -w '%{http_code}' "${STAGE_URL}/api/auth/me")"
  echo "== Edge health check: GET ${STAGE_URL}/ -> ${root_code} | /api/auth/me -> ${auth_code} =="
}

cmd="${1:-}"
keep_rds="false"
if [[ "${2:-}" == "--keep-rds" ]]; then
  keep_rds="true"
fi

case "$cmd" in
  status)
    show_status
    ;;
  sleep)
    echo "== Scaling all 11 ECS services to 0 =="
    scale_list 0 "${ALL_SERVICES[@]}"
    stop_ephemeral_tasks
    if [[ "$keep_rds" == "false" ]]; then
      stop_rds_if_available
    else
      echo "== Keeping RDS running (--keep-rds) =="
    fi
    echo "Staging is now sleeping. Run '$0 wake' ~3 minutes before demo."
    ;;
  sleep-heavy)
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
    echo "== Waking core + app services (leaving VieGem + Voice at 0) =="
    scale_list restore "${CORE_SERVICES[@]}" "${APP_SERVICES[@]}"
    verify_services false
    show_status
    ;;
  *)
    usage
    exit 1
    ;;
esac
