"""Run a single tool-less CompletionPort job locally via stdin/stdout."""
from __future__ import annotations

import json
import sys


class _LocalOutput:
    def __init__(self) -> None:
        self.parts: list[str] = []
        self.complete = False
        self.translation_error: str | None = None

    def xadd(self, _topic: str, row: dict) -> None:
        event = json.loads(row["event"])
        kind = event.get("type")
        if kind == "message-delta":
            text = event.get("text")
            if isinstance(text, str):
                self.parts.append(text)
        elif kind == "turn-complete":
            self.complete = True
            err = event.get("translation_error")
            if isinstance(err, str):
                self.translation_error = err

    def expire(self, _topic: str, _seconds: int) -> None:
        pass


def run_job(task: str, inline: str) -> dict:
    import os
    from pathlib import Path
    from worker import engine

    if task == "post_meeting_memory":
        from llm.strands_harness.multiagent.post_meeting_graph import run_post_meeting_graph

        owner = (os.environ.get("TINA_OWNER") or "").strip()
        raw_work = (os.environ.get("TINA_WORKSPACE_PATH") or "").strip()
        if not owner or not raw_work:
            raise ValueError("post_meeting_memory requires TINA_OWNER and TINA_WORKSPACE_PATH")
        payload = json.loads(inline)
        if not isinstance(payload, dict):
            raise ValueError("post_meeting_memory payload must be a JSON object")
        work = Path(raw_work)
        chat_root = engine._meeting_memory_root(work)
        res = run_post_meeting_graph(
            work=work,
            chat_root=chat_root,
            cards=list(payload.get("cards") or ()),
            transcript_notes=list(payload.get("transcript_notes") or ()),
            meeting_id=str(payload.get("meeting_id") or ""),
            meeting_title=str(payload.get("meeting_title") or ""),
            meeting_date=str(payload.get("meeting_date") or ""),
            platform=str(payload.get("platform") or "google_meet"),
            timeout_sec=float(payload.get("timeout_sec") or 60.0),
        )
        sys.stderr.write(
            f"post_meeting_memory meeting_id={payload.get('meeting_id')} ok={res.ok} "
            f"memories_written={res.memories_written} keys={res.memory_keys} "
            f"nodes={res.nodes_completed} wall_ms={res.wall_ms}\n"
        )
        return {
            "ok": res.ok,
            "memories_written": res.memories_written,
            "memory_keys": res.memory_keys,
            "nodes_completed": res.nodes_completed,
            "auth_error": res.auth_error,
            "error": res.error,
            "complete": True,
        }

    if task in ("canonical_notes", "meeting_state"):
        import redis
        client = redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
        try:
            if task == "canonical_notes":
                from worker.processed_notes import run as run_canonical_notes
                run_canonical_notes(client, Path(os.environ["TINA_WORKSPACE_PATH"]), inline)
                out_topic = os.environ.get("TINA_UNIT_OUT_TOPIC")
                if out_topic:
                    client.xadd(out_topic, {"event": json.dumps({"type": "turn-complete"})})
            else:
                from worker.live_assist import run as run_meeting_state
                run_meeting_state(client, inline)
        finally:
            client.close()
        return {"text": "ok", "complete": True}

    output = _LocalOutput()
    start = {"entrypoint": {"inline": inline}}
    if task == "polish":
        engine._run_dictation_polish(output, "local", start)
    elif task == "translate":
        engine._run_dictation_translate(output, "local", start)
    elif task == "knowledge":
        engine._run_meeting_knowledge(output, "local", start)
    elif task == "discussion":
        from worker.discussion_review import run as run_discussion_review
        run_discussion_review(output, "local", start)
    else:
        raise ValueError(f"Unsupported local completion task: {task}")
    result: dict = {"text": "".join(output.parts), "complete": output.complete}
    if output.translation_error is not None:
        result["translation_error"] = output.translation_error
    return result


if __name__ == "__main__":
    request = json.load(sys.stdin)
    envelope = run_job(request["task"], request["inline"])
    sys.stdout.write(json.dumps(envelope, ensure_ascii=False))
