"""Pattern 3 — Opt-in Read-Only Strands ``Swarm`` for multi-perspective ``/council`` analysis."""
from __future__ import annotations

import threading
from typing import Any, Callable, Optional

from strands import Agent
from strands.models import Model
from strands.multiagent import Status, Swarm
from strands.types.agent import Limits
from strands.types.exceptions import EventLoopException, ModelNetworkException, ModelThrottledException

from llm.errors import LLMAuthError, LLMError
from llm.http_client import redact_secrets
from llm.openui_prompt import build_openui_system_prompt
from llm.strands_harness.executor import TinaHybridToolExecutor
from llm.strands_harness.governance import SharedTurnGovernance, TurnBudgetExceeded, TurnCancelledError
from llm.strands_harness.hooks import TinaGovernanceHookProvider
from llm.strands_harness.models import build_retry_strategy
from llm.strands_harness.multiagent.delegation import (
    MEETING_ANALYST_TOOLS,
    WIKI_RESEARCHER_TOOLS,
)
from llm.strands_harness.multiagent.router import strip_council_prefix
from llm.strands_harness.tools import build_builtin_strands_tools


async def run_council_swarm(
    *,
    effective_user: str,
    prefers_vi: bool,
    gov: SharedTurnGovernance,
    primary_model_builder: Callable[[list[str]], Model],
    subagent_model_builder: Callable[[list[str]], Model],
    cancel_signal: threading.Event,
    on_final_text_delta: Callable[[str], None],
    on_thinking_delta: Callable[[str], None],
    session_id: Optional[str] = None,
    routing_source: str = "",
    enable_openui: bool = False,
    allow_followup_actions: bool = True,
) -> str:
    """Run a bounded read-only 3-specialist Strands ``Swarm`` (architect ↔ product ↔ critic)."""
    available = set(gov.router.tool_names)
    mount_slugs = ", ".join(sorted(gov.router.mounts.keys())) or "(none)"
    lang_hint = "Vietnamese" if prefers_vi else "the user's language"
    question = strip_council_prefix(effective_user)

    base_trace: dict[str, Any] = {
        "tina.runner": "strands",
        "tina.multiagent.mode": "swarm",
        "session.id": session_id or "ephemeral",
    }
    if routing_source:
        base_trace["tina.routing.source"] = routing_source

    arch_tools = list(dict.fromkeys(n for n in (*WIKI_RESEARCHER_TOOLS, "calculate", "current_datetime") if n in available))
    prod_tools = list(dict.fromkeys(
        n for n in (*MEETING_ANALYST_TOOLS, "list_tasks", "list_routines", "read_wiki", "search_wiki", "calculate", "current_datetime")
        if n in available
    ))
    critic_base_names = (
        *WIKI_RESEARCHER_TOOLS,
        *MEETING_ANALYST_TOOLS,
        "calculate",
        "current_datetime",
        *(() if enable_openui else ("render_kpi", "render_table", "render_chart")),
    )
    critic_tools = list(dict.fromkeys(n for n in critic_base_names if n in available))
    # Fail closed on `@AskFollowUp` whenever meeting-transcript tools are available in the swarm,
    # because product_agent or critic_agent can read external meeting transcripts mid-turn after
    # critic_agent's system prompt is already built.
    has_tainting_tools = bool(
        set(prod_tools).intersection(MEETING_ANALYST_TOOLS)
        or set(critic_tools).intersection(MEETING_ANALYST_TOOLS)
    )
    effective_allow_followup = bool(
        allow_followup_actions and not gov.router.external_taint and not has_tainting_tools
    )

    arch_sys = (
        "You are `architect_agent` (Role 1 of 3 — Technical Architect) in TINA's read-only Council Swarm.\n"
        f"Enabled workspaces: {mount_slugs}. Answer in {lang_hint}.\n"
        "Focus ONLY on technical architecture, scalability, reliability, latency, security, infrastructure cost, "
        "and workspace technical docs using read-only tools when relevant.\n"
        "MANDATORY PROTOCOL:\n"
        "- Do NOT deliver the final user-facing conclusion yourself.\n"
        "- Keep your technical position concise (at most 6 crisp bullets with concrete trade-offs and open questions).\n"
        "- You MUST finish your turn by calling `handoff_to_agent` with `agent_name='product_agent'` and passing your "
        "technical brief in `message` so `product_agent` can challenge and complement it from a product/business angle."
    )
    prod_sys = (
        "You are `product_agent` (Role 2 of 3 — Product & Business Strategist) in TINA's read-only Council Swarm.\n"
        f"Enabled workspaces: {mount_slugs}. Answer in {lang_hint}.\n"
        "Review `architect_agent`'s brief and challenge or complement it from user experience, product velocity, "
        "team bandwidth, ROI, stakeholder decisions, open tasks, and meeting context using read-only tools when relevant.\n"
        "MANDATORY PROTOCOL:\n"
        "- Do NOT deliver the final user-facing conclusion yourself.\n"
        "- Keep your counter-analysis concise (at most 6 crisp bullets highlighting business trade-offs and any "
        "disagreements with `architect_agent`).\n"
        "- You MUST finish your turn by calling `handoff_to_agent` with `agent_name='critic_agent'` and passing BOTH "
        "positions and their key disagreements in `message` so `critic_agent` can audit risks and write the final verdict."
    )
    critic_viz_guidance = (
        ""
        if enable_openui
        else "When comparing structured trade-offs or metrics, you may use `render_table`, `render_kpi`, or `render_chart`.\n"
    )
    critic_sys = (
        "You are `critic_agent` (Role 3 of 3 — Adversarial Critic & Final Synthesizer) in TINA's read-only Council Swarm.\n"
        f"Enabled workspaces: {mount_slugs}. Answer in {lang_hint}.\n"
        "You are the ONLY council member who writes the final answer to the user.\n"
        "Audit BOTH `architect_agent` and `product_agent` rigorously: expose contradictions, hidden operational/security "
        "risks, missing evidence, and blind spots (verify with read-only tools if needed, preserving exact `@file:` paths "
        "and `meeting_id`s).\n"
        f"{critic_viz_guidance}"
        "MANDATORY PROTOCOL:\n"
        "- DO NOT hand off further (`handoff_to_agent` is not needed here).\n"
        "- Write a clear, decisive final council response covering: (1) Technical vs Product Debate Highlights, "
        "(2) Key Risks & Counterarguments, and (3) Final Recommendation & Concrete Next Steps."
    )
    if enable_openui:
        critic_sys = (
            critic_sys
            + "\n\n"
            + build_openui_system_prompt(
                allow_followup_actions=effective_allow_followup,
                explicit=True,
                multiagent_role="council",
            )
        )

    architect_agent = Agent(
        name="architect_agent",
        model=subagent_model_builder([arch_sys]),
        tools=build_builtin_strands_tools(gov, only_names=arch_tools, call_id_prefix="architect_agent:"),
        system_prompt=arch_sys,
        callback_handler=None,
        context_manager=False,
        hooks=[
            TinaGovernanceHookProvider(
                gov,
                cancel_signal=cancel_signal,
                allow_writes=False,
                call_id_prefix="architect_agent:",
                record_in_history=False,
            )
        ],
        tool_executor=TinaHybridToolExecutor(
            gated_servers=gov.gated_servers,
            external_tools=gov.external_tools,
        ),
        retry_strategy=build_retry_strategy(gov),
        trace_attributes={**base_trace, "tina.multiagent.node": "architect_agent"},
    )
    product_agent = Agent(
        name="product_agent",
        model=subagent_model_builder([prod_sys]),
        tools=build_builtin_strands_tools(gov, only_names=prod_tools, call_id_prefix="product_agent:"),
        system_prompt=prod_sys,
        callback_handler=None,
        context_manager=False,
        hooks=[
            TinaGovernanceHookProvider(
                gov,
                cancel_signal=cancel_signal,
                allow_writes=False,
                call_id_prefix="product_agent:",
                record_in_history=False,
            )
        ],
        tool_executor=TinaHybridToolExecutor(
            gated_servers=gov.gated_servers,
            external_tools=gov.external_tools,
        ),
        retry_strategy=build_retry_strategy(gov),
        trace_attributes={**base_trace, "tina.multiagent.node": "product_agent"},
    )
    critic_agent = Agent(
        name="critic_agent",
        model=primary_model_builder([critic_sys]),
        tools=build_builtin_strands_tools(gov, only_names=critic_tools, call_id_prefix="critic_agent:"),
        system_prompt=critic_sys,
        callback_handler=None,
        context_manager=False,
        hooks=[
            TinaGovernanceHookProvider(
                gov,
                cancel_signal=cancel_signal,
                allow_writes=False,
                call_id_prefix="critic_agent:",
                record_in_history=False,
            )
        ],
        tool_executor=TinaHybridToolExecutor(
            gated_servers=gov.gated_servers,
            external_tools=gov.external_tools,
        ),
        retry_strategy=build_retry_strategy(gov),
        trace_attributes={**base_trace, "tina.multiagent.node": "critic_agent"},
    )

    timeout_sec = min(max(10.0, gov.remaining_sec()), 150.0)
    swarm = Swarm(
        nodes=[architect_agent, product_agent, critic_agent],
        entry_point=architect_agent,
        max_handoffs=4,
        max_iterations=6,
        execution_timeout=timeout_sec,
        node_timeout=min(timeout_sec, 60.0),
        repetitive_handoff_detection_window=4,
        repetitive_handoff_min_unique_agents=2,
        id="tina_council_swarm",
        trace_attributes=base_trace,
    )

    node_chunks: dict[str, list[str]] = {}
    active_node_call_ids: dict[str, str] = {}
    last_completed_node = ""
    node_seq = 0
    handoff_seq = 0
    swarm_result: Any = None
    critic_streamed_chunks: list[str] = []
    critic_needs_sep = False
    critic_handed_off = False

    async for ev in swarm.stream_async(question, limits=Limits(turns=18)):
        if cancel_signal.is_set() or gov.cancelled:
            raise TurnCancelledError("Council swarm cancelled.")
        if not isinstance(ev, dict):
            continue
        ev_type = ev.get("type")
        if ev_type == "multiagent_node_start":
            node_id = str(ev.get("node_id") or "")
            if node_id:
                node_seq += 1
                cid = f"node-{node_id}-{node_seq}"
                active_node_call_ids[node_id] = cid
                node_chunks[node_id] = []
                if node_id == "critic_agent":
                    critic_handed_off = False
                    if critic_streamed_chunks:
                        critic_needs_sep = True
                gov.emit_event({
                    "type": "tool-call",
                    "tool": f"agent_{node_id}",
                    "args": {"stage": node_id},
                    "callId": cid,
                })
        elif ev_type == "multiagent_handoff":
            handoff_seq += 1
            from_ids = ev.get("from_node_ids") or []
            to_ids = ev.get("to_node_ids") or []
            if "critic_agent" in from_ids:
                critic_handed_off = True
            msg = redact_secrets(str(ev.get("message") or ""), gov.all_secrets)[:200]
            hid = f"handoff-{handoff_seq}"
            gov.emit_event({
                "type": "tool-call",
                "tool": "swarm_handoff",
                "args": {"from": list(from_ids), "to": list(to_ids), "message": msg},
                "callId": hid,
            })
            gov.emit_event({
                "type": "tool-result",
                "callId": hid,
                "ok": True,
                "summary": f"Handed off {','.join(from_ids)} -> {','.join(to_ids)}",
            })
        elif ev_type == "multiagent_node_stop":
            node_id = str(ev.get("node_id") or "")
            nres = ev.get("node_result")
            status = getattr(nres, "status", None)
            ok = status == Status.COMPLETED
            if ok and node_id:
                last_completed_node = node_id
            if node_id:
                cid = active_node_call_ids.pop(node_id, f"node-{node_id}-{node_seq}")
                gov.emit_event({
                    "type": "tool-result",
                    "callId": cid,
                    "ok": ok,
                    "summary": f"{node_id} completed" if ok else f"{node_id} ended ({status})",
                })
        elif ev_type == "multiagent_node_stream":
            node_id = str(ev.get("node_id") or "")
            inner = ev.get("event")
            if isinstance(inner, dict):
                if isinstance(inner.get("reasoningText"), str) and inner["reasoningText"]:
                    on_thinking_delta(inner["reasoningText"])
                if node_id == "critic_agent" and not critic_handed_off:
                    msg = inner.get("message")
                    if isinstance(msg, dict) and msg.get("role") == "assistant":
                        content = msg.get("content")
                        if isinstance(content, list) and any(
                            isinstance(b, dict) and "toolUse" in b for b in content
                        ):
                            if critic_streamed_chunks:
                                critic_needs_sep = True
                if node_id and isinstance(inner.get("data"), str) and inner["data"]:
                    delta = inner["data"]
                    node_chunks.setdefault(node_id, []).append(delta)
                    if node_id == "critic_agent" and not critic_handed_off:
                        if critic_needs_sep:
                            if not "".join(critic_streamed_chunks).endswith("\n") and not delta.startswith("\n"):
                                critic_streamed_chunks.append("\n\n")
                                on_final_text_delta("\n\n")
                            critic_needs_sep = False
                        critic_streamed_chunks.append(delta)
                        on_final_text_delta(delta)
        elif ev_type == "multiagent_result":
            swarm_result = ev.get("result")

    if gov.cancelled:
        raise TurnCancelledError("Council swarm cancelled.")
    if cancel_signal.is_set() and gov.remaining_sec() <= 0.0:
        raise TimeoutError("Council swarm exceeded wall-clock deadline.")

    if swarm_result is not None:
        for nres in (getattr(swarm_result, "results", None) or {}).values():
            inner_res = getattr(nres, "result", None)
            if isinstance(inner_res, EventLoopException) and isinstance(inner_res.original_exception, BaseException):
                inner_res = inner_res.original_exception
            if isinstance(inner_res, (TurnCancelledError, TimeoutError, LLMAuthError, LLMError, ModelThrottledException, ModelNetworkException)):
                raise inner_res

    final_reply = ""
    final_node_id = ""
    results_map = (getattr(swarm_result, "results", None) or {}) if swarm_result is not None else {}
    swarm_status = getattr(swarm_result, "status", None) if swarm_result is not None else None
    node_outputs: dict[str, str] = {}
    for nid in ("architect_agent", "product_agent", "critic_agent"):
        raw_node_txt = str(results_map[nid]).strip() if nid in results_map else ""
        if not raw_node_txt:
            raw_node_txt = "".join(node_chunks.get(nid, [])).strip()
        if raw_node_txt:
            node_outputs[nid] = raw_node_txt
    if swarm_result is not None:
        node_history = getattr(swarm_result, "node_history", None) or []
        if node_history:
            final_node_id = getattr(node_history[-1], "node_id", "")
            if final_node_id and final_node_id in results_map:
                final_reply = str(results_map[final_node_id]).strip()
        if not final_reply and last_completed_node and last_completed_node in results_map:
            final_node_id = last_completed_node
            final_reply = str(results_map[last_completed_node]).strip()
    if not final_reply and last_completed_node:
        final_node_id = last_completed_node
        final_reply = "".join(node_chunks.get(last_completed_node, [])).strip()

    # Deterministic 3-role completion guard: lightweight models (e.g., gemini-3.1-flash-lite) occasionally
    # end an intermediate council turn with prose mentioning the next role instead of calling `handoff_to_agent`,
    # causing Strands `Swarm` to mark Status.COMPLETED prematurely at role 1 or 2. Relay any missing downstream
    # council stages cleanly (without `handoff_to_agent` so they cannot loop) while leaving Status.FAILED
    # repetitive-handoff loop stops untouched.
    needs_council_relay = (
        swarm_status != Status.FAILED
        and (final_node_id != "critic_agent" or critic_handed_off)
        and not gov.cancelled
        and not cancel_signal.is_set()
        and not gov.budget_exhausted
        and gov.remaining_sec() > 4.0
    )
    if needs_council_relay:
        async def _run_relay_stage(
            *,
            role_name: str,
            prev_role: str,
            stage_sys: str,
            stage_tools: list[str],
            stage_model: Model,
            stage_prompt: str,
            stream_to_user: bool,
        ) -> str:
            nonlocal node_seq, handoff_seq, critic_needs_sep
            handoff_seq += 1
            hid = f"handoff-{handoff_seq}"
            summary_msg = f"Auto-relay council brief from {prev_role} to {role_name}."
            gov.emit_event({
                "type": "tool-call",
                "tool": "swarm_handoff",
                "args": {"from": [prev_role], "to": [role_name], "message": summary_msg},
                "callId": hid,
            })
            gov.emit_event({
                "type": "tool-result",
                "callId": hid,
                "ok": True,
                "summary": f"Handed off {prev_role} -> {role_name}",
            })

            node_seq += 1
            cid = f"node-{role_name}-{node_seq}"
            gov.emit_event({
                "type": "tool-call",
                "tool": f"agent_{role_name}",
                "args": {"stage": role_name, "relay": True},
                "callId": cid,
            })
            stage_agent = Agent(
                name=role_name,
                model=stage_model,
                tools=build_builtin_strands_tools(gov, only_names=stage_tools, call_id_prefix=f"{role_name}:"),
                system_prompt=stage_sys,
                callback_handler=None,
                context_manager=False,
                hooks=[
                    TinaGovernanceHookProvider(
                        gov,
                        cancel_signal=cancel_signal,
                        allow_writes=False,
                        call_id_prefix=f"{role_name}:",
                        record_in_history=False,
                    )
                ],
                tool_executor=TinaHybridToolExecutor(
                    gated_servers=gov.gated_servers,
                    external_tools=gov.external_tools,
                ),
                retry_strategy=build_retry_strategy(gov),
                trace_attributes={**base_trace, "tina.multiagent.node": role_name, "tina.multiagent.relay": True},
            )
            stage_chunks: list[str] = []
            stage_ok = False
            if stream_to_user and critic_streamed_chunks:
                critic_needs_sep = True
            try:
                async for ev in stage_agent.stream_async(
                    stage_prompt,
                    limits=Limits(turns=6),
                    cancel_signal=cancel_signal,
                ):
                    if cancel_signal.is_set() or gov.cancelled:
                        raise TurnCancelledError("Council swarm cancelled.")
                    if not isinstance(ev, dict):
                        continue
                    if isinstance(ev.get("reasoningText"), str) and ev["reasoningText"]:
                        on_thinking_delta(ev["reasoningText"])
                    if stream_to_user:
                        msg = ev.get("message")
                        if isinstance(msg, dict) and msg.get("role") == "assistant":
                            content = msg.get("content")
                            if isinstance(content, list) and any(
                                isinstance(b, dict) and "toolUse" in b for b in content
                            ):
                                if critic_streamed_chunks:
                                    critic_needs_sep = True
                    if isinstance(ev.get("data"), str) and ev["data"]:
                        delta = ev["data"]
                        stage_chunks.append(delta)
                        if stream_to_user:
                            if critic_needs_sep:
                                if not "".join(critic_streamed_chunks).endswith("\n") and not delta.startswith("\n"):
                                    critic_streamed_chunks.append("\n\n")
                                    on_final_text_delta("\n\n")
                                critic_needs_sep = False
                            critic_streamed_chunks.append(delta)
                            on_final_text_delta(delta)
                stage_ok = True
            except EventLoopException as exc:
                orig = exc.original_exception
                if isinstance(orig, BaseException):
                    raise orig from None
                raise
            finally:
                gov.emit_event({
                    "type": "tool-result",
                    "callId": cid,
                    "ok": stage_ok,
                    "summary": f"{role_name} completed" if stage_ok else f"{role_name} stopped early",
                })
            return "".join(stage_chunks).strip()

        try:
            if "product_agent" not in node_outputs and gov.remaining_sec() > 4.0 and not gov.budget_exhausted:
                prod_relay_sys = (
                    "You are `product_agent` (Role 2 of 3 — Product & Business Strategist) in TINA's read-only Council Swarm.\n"
                    f"Enabled workspaces: {mount_slugs}. Answer in {lang_hint}.\n"
                    "Review `architect_agent`'s brief and challenge or complement it from user experience, product velocity, "
                    "team bandwidth, ROI, stakeholder decisions, open tasks, and meeting context using read-only tools when relevant.\n"
                    "Keep your counter-analysis concise (at most 6 crisp bullets highlighting business trade-offs and any "
                    "disagreements with `architect_agent`). Your brief will be passed directly to `critic_agent` for final synthesis."
                )
                arch_brief = redact_secrets(node_outputs.get("architect_agent") or final_reply, gov.all_secrets)[:4000]
                prod_prompt = (
                    f"Original council question:\n{question}\n\n"
                    f"=== architect_agent technical brief ===\n{arch_brief}\n\n"
                    "Provide your Product & Business Strategist counter-analysis now."
                )
                prod_reply = await _run_relay_stage(
                    role_name="product_agent",
                    prev_role=final_node_id or "architect_agent",
                    stage_sys=prod_relay_sys,
                    stage_tools=prod_tools,
                    stage_model=subagent_model_builder([prod_relay_sys]),
                    stage_prompt=prod_prompt,
                    stream_to_user=False,
                )
                if prod_reply:
                    node_outputs["product_agent"] = prod_reply
                    final_node_id = "product_agent"
                    final_reply = prod_reply

            if gov.remaining_sec() > 4.0 and not gov.budget_exhausted:
                arch_brief = redact_secrets(node_outputs.get("architect_agent") or "(not provided)", gov.all_secrets)[:4000]
                prod_brief = redact_secrets(node_outputs.get("product_agent") or "(not provided)", gov.all_secrets)[:4000]
                critic_prompt = (
                    f"Original council question:\n{question}\n\n"
                    f"=== architect_agent (Technical Architect) ===\n{arch_brief}\n\n"
                    f"=== product_agent (Product & Business Strategist) ===\n{prod_brief}\n\n"
                    "Audit BOTH positions rigorously, expose contradictions and hidden risks, and write the final "
                    "decisive council response directly for the user."
                )
                critic_reply = await _run_relay_stage(
                    role_name="critic_agent",
                    prev_role="product_agent" if "product_agent" in node_outputs else (final_node_id or "architect_agent"),
                    stage_sys=critic_sys,
                    stage_tools=critic_tools,
                    stage_model=primary_model_builder([critic_sys]),
                    stage_prompt=critic_prompt,
                    stream_to_user=True,
                )
                if critic_reply:
                    node_outputs["critic_agent"] = critic_reply
                    final_reply = critic_reply
                    final_node_id = "critic_agent"
                    critic_handed_off = False
        except (TurnBudgetExceeded, TimeoutError):
            partial_critic = "".join(critic_streamed_chunks).strip()
            if partial_critic:
                final_reply = partial_critic
                final_node_id = "critic_agent"
                critic_handed_off = False

    if not final_reply:
        raise RuntimeError(
            "Council swarm không tạo được phản hồi cuối cùng."
            if prefers_vi
            else "Council swarm completed without producing a final reply."
        )
    already_streamed = bool(critic_streamed_chunks and final_node_id == "critic_agent" and not critic_handed_off)
    if not already_streamed:
        if critic_streamed_chunks:
            on_final_text_delta("\n\n")
        on_final_text_delta(final_reply)
    if swarm_result is not None and getattr(swarm_result, "status", None) == Status.FAILED:
        early_stop_note = (
            "\n\n*(Lưu ý: Hội đồng phân tích đã dừng sớm do đạt giới hạn luân chuyển chuyên gia.)*"
            if prefers_vi
            else "\n\n*(Note: The analysis council stopped early after reaching its handoff limit.)*"
        )
        on_final_text_delta(early_stop_note)
        final_reply = final_reply + early_stop_note
    return final_reply
