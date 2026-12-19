ARG WORKER_BASE
ARG AGENT_BASE
ARG RUNTIME_BASE

FROM ${WORKER_BASE} AS worker
RUN uv pip install --python /opt/venv/bin/python --no-cache boto3 "strands-agents[openai,anthropic,gemini,otel]>=1.0,<2" && \
    mkdir -p /workspaces && chown 1000:1000 /workspaces && chmod 0755 /workspaces && \
    rm -f /app/llm/antigravity.py /app/llm/bedrock_workspace.py /app/llm/codex.py /app/llm/groq_responses.py /etc/codex/requirements.toml
COPY core/agent/shared/s3_workspace.py core/agent/shared/adapters.py /app/shared/
COPY core/agent/llm/agent_reach.py core/agent/llm/bedrock_converse.py core/agent/llm/citations.py core/agent/llm/claude_code.py core/agent/llm/errors.py core/agent/llm/http_client.py core/agent/llm/meeting_tools.py core/agent/llm/model_capabilities.py core/agent/llm/ports.py core/agent/llm/registry.py core/agent/llm/routine_tools.py core/agent/llm/task_tools.py core/agent/llm/ui_payloads.py core/agent/llm/utility_tools.py core/agent/llm/workspace_mcp.py core/agent/llm/workspace_tools.py /app/llm/
COPY core/agent/llm/unified /app/llm/unified
COPY core/agent/llm/strands_harness /app/llm/strands_harness
COPY core/agent/worker/engine.py core/agent/worker/voice_sandbox.py core/agent/worker/workspace_stream.py core/agent/worker/workspace_sync.py /app/worker/

FROM ${AGENT_BASE} AS agent
RUN uv pip install --python /opt/venv/bin/python --no-cache "strands-agents[openai,anthropic,gemini,otel]>=1.0,<2" && \
    rm -f /app/llm/antigravity.py /app/llm/bedrock_workspace.py /app/llm/codex.py /app/llm/groq_responses.py
COPY core/agent/shared/s3_workspace.py core/agent/shared/adapters.py /app/shared/
COPY core/agent/llm/agent_reach.py core/agent/llm/bedrock_converse.py core/agent/llm/citations.py core/agent/llm/claude_code.py core/agent/llm/errors.py core/agent/llm/http_client.py core/agent/llm/meeting_tools.py core/agent/llm/model_capabilities.py core/agent/llm/ports.py core/agent/llm/registry.py core/agent/llm/routine_tools.py core/agent/llm/task_tools.py core/agent/llm/ui_payloads.py core/agent/llm/utility_tools.py core/agent/llm/workspace_mcp.py core/agent/llm/workspace_tools.py /app/llm/
COPY core/agent/llm/unified /app/llm/unified
COPY core/agent/llm/strands_harness /app/llm/strands_harness
COPY core/agent/worker/local_completion.py /app/worker/
COPY core/agent/control_plane/api.py core/agent/control_plane/aws_voice_chatgpt.py core/agent/control_plane/config_test.py core/agent/control_plane/dispatch.py core/agent/control_plane/git_credentials.py core/agent/control_plane/local_completion.py core/agent/control_plane/meeting_voice_completion.py core/agent/control_plane/model_probe.py core/agent/control_plane/system_mounts.py core/agent/control_plane/worker_meeting_bridge.py core/agent/control_plane/workspace_attach.py core/agent/control_plane/workspace_membership.py core/agent/control_plane/workspace_reader.py core/agent/control_plane/workspace_store.py core/agent/control_plane/routines.py core/agent/control_plane/workspace_routines.py core/agent/control_plane/config.v1.json /app/control_plane/

FROM ${RUNTIME_BASE} AS runtime
COPY core/runtime/src/runtime_kernel/__main__.py core/runtime/src/runtime_kernel/ecs_backend.py core/runtime/src/runtime_kernel/dynamic_workspace.py core/runtime/src/runtime_kernel/s3_workspace.py core/runtime/src/runtime_kernel/egress_proxy.py core/runtime/src/runtime_kernel/enforcement.py core/runtime/src/runtime_kernel/profiles.py core/runtime/src/runtime_kernel/workspace_tasks.py core/runtime/src/runtime_kernel/kernel.py core/runtime/src/runtime_kernel/config.v1.json /app/src/runtime_kernel/
