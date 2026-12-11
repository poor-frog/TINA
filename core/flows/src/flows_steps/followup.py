"""Post-meeting email: one recipient-bound link to each saved artifact, with durable progress."""
from __future__ import annotations

import datetime
import json
import math
import re
from urllib.parse import quote, urlencode, urlsplit

from flows import Done, StepError
from . import common, mailtext, meeting
from .notify import notify
from .email_design import render_followup

_ICT = datetime.timezone(datetime.timedelta(hours=7))


def _meeting_time_meta(row: dict) -> tuple[str, str]:
    """Format the meeting timestamp in ICT (UTC+7) plus a 2-char calendar day badge."""
    for key in ("start_time", "scheduled_at", "created_at"):
        raw = row.get(key)
        if not raw:
            continue
        try:
            dt = datetime.datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            local = dt.astimezone(_ICT)
            label = f"{local.day:02d} Thg {local.month:02d} lúc {local.hour:02d}:{local.minute:02d} ICT"
            return label, f"{local.day:02d}"
        except Exception:  # noqa: BLE001
            continue
    return "", ""


def _address(value) -> str:
    value = str(value or "").strip().lower()
    return value if len(value) <= 254 and re.fullmatch(r'[^\s@<>;,:()\[\]"\\]+@[^\s@<>;,:()\[\]"\\]+', value) else ""


def send(ctx):
    uid = str(ctx.refs["uid"])
    row = meeting.meeting_row(uid, ctx.refs.get("meeting_id"), ctx.refs.get("native"))
    if not row or not str(row.get("id", "")).isdigit():
        raise StepError("Cannot send meeting follow-up: owned meeting is unavailable")
    mid = row["id"]
    data = row.get("data") or {}
    if row.get("shared") is True or data.get("artifact_deletion"):
        raise StepError("Cannot send follow-up for an unowned or deleted meeting", retryable=False)
    status, owner = common.http(
        "GET", f"{common.ADMIN_API}/admin/users/{quote(uid, safe='')}", common._admin_headers())
    if status != 200 or not isinstance(owner, dict) or not _address(owner.get("email")):
        raise StepError("Cannot resolve meeting owner's email", retryable=status >= 500)
    organizer = _address(owner["email"])
    organizer_name = " ".join(str(owner.get("name") or "").split())[:100]
    meeting_time, calendar_day = _meeting_time_meta(row)
    title = " ".join(str(data.get("title") or ctx.refs.get("title") or ctx.refs.get("native") or "Cuộc họp").split())[:512]
    participants = [organizer]
    followup = ctx.flow.param("attendee_followup") if ctx.flow else None
    attendee_followup_on = (ctx.refs.get("share") is not False
                            and (followup is None or str(followup).strip().lower()
                                 not in ("off", "none", "false", "0")))
    platform = row.get("platform") or ctx.refs.get("platform")
    attendance_lookup = None
    attendance_retryable = False
    if platform == "google_meet":
        attendees = []
        attendance_lookup = "not_requested"
        if attendee_followup_on:
            attendance_lookup = "unavailable"
            native = row.get("native_meeting_id") or ctx.refs.get("native")
            try:
                roster = (meeting.meeting_participants(uid, mid, platform, str(native))
                          if native else None)
                if roster:
                    attendance_lookup = str(roster.get("observed_roster") or "unavailable")
                    attendance_retryable = roster.get("attendance_retryable") is True
                    if attendance_lookup == "recorded":
                        rows = roster.get("participants")
                        attendees = [p.get("email") for p in rows if isinstance(p, dict)
                                     and p.get("source") == "attendance"] if isinstance(rows, list) else []
            except StepError as error:
                attendance_retryable = error.retryable
            for attendee in attendees:
                address = _address(attendee)
                if address and address not in participants:
                    participants.append(address)
    else:
        attendees = list(data.get("attendees") or []) + list(ctx.refs.get("participants") or [])
        declined = {_address(a.get("email")) for a in attendees
                    if isinstance(a, dict) and str(a.get("partstat", "")).upper() == "DECLINED"}
        for attendee in attendees:
            if isinstance(attendee, dict):
                if str(attendee.get("partstat", "")).upper() == "DECLINED":
                    continue
                attendee = attendee.get("email")
            address = _address(attendee)
            if address and address not in declined and address not in participants:
                participants.append(address)
    mailbox = _address(mailtext.mailbox_address())
    allowed_domains = common.attendee_domains(ctx, organizer)
    participants = [a for a in participants if a != mailbox
                    and (a == organizer or a.rsplit("@", 1)[-1] in allowed_domains)]
    recipients = [organizer] if organizer in participants and common.setting(uid, "mail_minutes") else []
    if attendee_followup_on:
        recipients.extend(a for a in participants if a != organizer)

    report = str(ctx.prior["process_meeting"]["report"]).strip()
    insights = ctx.prior["process_meeting"].get("insights")
    if not isinstance(insights, dict):
        insights = None
    if not report:
        raise StepError("Cannot send meeting follow-up without a summary", retryable=False)
    if not ctx.scratch.get("summary_saved"):
        annotate_body: dict = {"summary": report}
        metadata: dict = {}
        _placeholder_meta = {"", "none", "null", "n/a", "na", "unknown", "tbd", "unassigned", "unspecified", "không rõ", "chưa rõ"}

        def _clean_meta_tag(val) -> str:
            if not isinstance(val, str):
                return ""
            cleaned = " ".join(val.split()).strip(" :–—-@")[:80]
            return "" if cleaned.casefold() in _placeholder_meta else cleaned

        if isinstance(insights, dict) and isinstance(insights.get("chapters"), list):
            clean_chapters = []
            for ch in insights["chapters"][:8]:
                if not isinstance(ch, dict):
                    continue
                ch_title = " ".join(str(ch.get("title") or "").split())[:80]
                ch_summary = " ".join(str(ch.get("summary") or "").split())[:400]
                if not ch_title or not ch_summary:
                    continue
                item: dict = {"title": ch_title, "summary": ch_summary}
                start_ms = ch.get("start_ms")
                if (not isinstance(start_ms, bool) and isinstance(start_ms, (int, float))
                        and math.isfinite(start_ms) and start_ms >= 0):
                    item["start_ms"] = int(round(start_ms))
                segment_id = ch.get("segment_id")
                if isinstance(segment_id, str) and segment_id.strip():
                    item["segment_id"] = segment_id.strip()[:120]
                clean_chapters.append(item)
            metadata["tina_chapters"] = clean_chapters if clean_chapters else None
        if isinstance(insights, dict) and isinstance(insights.get("decisions"), list):
            clean_decisions = []
            for dec in insights["decisions"][:8]:
                if not isinstance(dec, dict):
                    continue
                dec_text = " ".join(str(dec.get("text") or "").split())[:400]
                if not dec_text:
                    continue
                item = {"text": dec_text}
                owner = _clean_meta_tag(dec.get("owner"))
                if owner:
                    item["owner"] = owner
                start_ms = dec.get("start_ms")
                if (not isinstance(start_ms, bool) and isinstance(start_ms, (int, float))
                        and math.isfinite(start_ms) and start_ms >= 0):
                    item["start_ms"] = int(round(start_ms))
                segment_id = dec.get("segment_id")
                if isinstance(segment_id, str) and segment_id.strip():
                    item["segment_id"] = segment_id.strip()[:120]
                clean_decisions.append(item)
            metadata["tina_decisions"] = clean_decisions if clean_decisions else None
        if isinstance(insights, dict) and isinstance(insights.get("action_item_records"), list):
            clean_actions = []
            for act in insights["action_item_records"][:8]:
                if not isinstance(act, dict):
                    continue
                act_text = " ".join(str(act.get("text") or "").split())[:400]
                if not act_text:
                    continue
                item = {"text": act_text}
                owner = _clean_meta_tag(act.get("owner"))
                if owner:
                    item["owner"] = owner
                due = _clean_meta_tag(act.get("due"))
                if due:
                    item["due"] = due
                start_ms = act.get("start_ms")
                if (not isinstance(start_ms, bool) and isinstance(start_ms, (int, float))
                        and math.isfinite(start_ms) and start_ms >= 0):
                    item["start_ms"] = int(round(start_ms))
                segment_id = act.get("segment_id")
                if isinstance(segment_id, str) and segment_id.strip():
                    item["segment_id"] = segment_id.strip()[:120]
                clean_actions.append(item)
            metadata["tina_action_items"] = clean_actions if clean_actions else None
        if isinstance(insights, dict) and isinstance(insights.get("summary_claims"), list):
            clean_claims = []
            for cl in insights["summary_claims"][:8]:
                if not isinstance(cl, dict):
                    continue
                # Store a compact 180-char prefix for citation binding so long Vietnamese recaps stay well
                # under meeting-api's 16KB ASCII-escaped metadata ceiling.
                cl_text = " ".join(str(cl.get("text") or "").split())[:180]
                if not cl_text:
                    continue
                item = {"text": cl_text}
                cl_title = " ".join(str(cl.get("title") or "").split()).strip(" :–—-")[:80]
                if cl_title:
                    item["title"] = cl_title
                start_ms = cl.get("start_ms")
                if (not isinstance(start_ms, bool) and isinstance(start_ms, (int, float))
                        and math.isfinite(start_ms) and start_ms >= 0):
                    item["start_ms"] = int(round(start_ms))
                segment_id = cl.get("segment_id")
                if isinstance(segment_id, str) and segment_id.strip():
                    item["segment_id"] = segment_id.strip()[:120]
                clean_claims.append(item)
            metadata["tina_summary_claims"] = clean_claims if clean_claims else None
        if isinstance(insights, dict) and isinstance(insights.get("question_records"), list):
            clean_questions = []
            for q in insights["question_records"][:8]:
                if not isinstance(q, dict):
                    continue
                q_text = " ".join(str(q.get("text") or "").split())[:400]
                if not q_text:
                    continue
                q_status = "answered" if str(q.get("status") or "").strip().lower() == "answered" else "open"
                item = {"text": q_text, "status": q_status}
                if q_status == "answered":
                    ans = " ".join(str(q.get("answer_summary") or "").split())[:400]
                    if ans and ans.casefold() not in _placeholder_meta:
                        item["answer_summary"] = ans
                start_ms = q.get("start_ms")
                if (not isinstance(start_ms, bool) and isinstance(start_ms, (int, float))
                        and math.isfinite(start_ms) and start_ms >= 0):
                    item["start_ms"] = int(round(start_ms))
                segment_id = q.get("segment_id")
                if isinstance(segment_id, str) and segment_id.strip():
                    item["segment_id"] = segment_id.strip()[:120]
                clean_questions.append(item)
            metadata["tina_questions"] = clean_questions if clean_questions else None
        if isinstance(insights, dict) and "sentiment" in insights:
            raw_sent = insights.get("sentiment")
            if isinstance(raw_sent, dict):
                p_raw = raw_sent.get("positive_pct")
                n_raw = raw_sent.get("neutral_pct")
                g_raw = raw_sent.get("negative_pct")
                if all(
                    not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
                    for v in (p_raw, n_raw, g_raw)
                ):
                    pos_i = max(0, min(100, int(round(p_raw))))
                    neu_i = max(0, min(100, int(round(n_raw))))
                    neg_i = max(0, min(100, int(round(g_raw))))
                    tot = pos_i + neu_i + neg_i
                    if tot <= 0:
                        pos_i, neu_i, neg_i = 0, 100, 0
                    elif tot != 100:
                        neu_i = max(0, 100 - pos_i - neg_i)
                        if pos_i + neu_i + neg_i != 100:
                            pos_i = max(0, 100 - neg_i)
                            neu_i = 0
                    clean_moments = []
                    for mom in (raw_sent.get("moments") or [])[:8]:
                        if not isinstance(mom, dict):
                            continue
                        pol = str(mom.get("polarity") or "").strip().lower()
                        if pol not in ("positive", "negative"):
                            continue
                        reason = " ".join(str(mom.get("reason") or "").split())[:180]
                        if not reason:
                            continue
                        item = {"polarity": pol, "reason": reason}
                        start_ms = mom.get("start_ms")
                        if (not isinstance(start_ms, bool) and isinstance(start_ms, (int, float))
                                and math.isfinite(start_ms) and start_ms >= 0):
                            item["start_ms"] = int(round(start_ms))
                        segment_id = mom.get("segment_id")
                        if isinstance(segment_id, str) and segment_id.strip():
                            item["segment_id"] = segment_id.strip()[:120]
                        clean_moments.append(item)
                    metadata["tina_sentiment"] = {
                        "positive_pct": pos_i,
                        "neutral_pct": neu_i,
                        "negative_pct": neg_i,
                        "moments": clean_moments,
                    }
                else:
                    metadata["tina_sentiment"] = None
            else:
                metadata["tina_sentiment"] = None
        if metadata:
            # meeting-api's check_metadata_bounds caps merged metadata at 16KB using json.dumps (ensure_ascii=True,
            # so Vietnamese accented characters count as 6 bytes each). Fit inside a 14KB budget proactively by
            # trimming verbose text before dropping lowest-priority keys, rather than hitting 413 and losing all 5.
            def _meta_bytes(obj: dict) -> int:
                return len(json.dumps(obj).encode("utf-8"))

            if _meta_bytes(metadata) > 14_000:
                for cap in (200, 120):
                    if _meta_bytes(metadata) <= 14_000:
                        break
                    for mkey, fields in (
                        ("tina_chapters", ("summary",)),
                        ("tina_questions", ("answer_summary", "text")),
                        ("tina_action_items", ("text",)),
                        ("tina_decisions", ("text",)),
                        ("tina_summary_claims", ("text",)),
                    ):
                        rows = metadata.get(mkey)
                        if not isinstance(rows, list):
                            continue
                        for row in rows:
                            for fname in fields:
                                if isinstance(row.get(fname), str) and len(row[fname]) > cap:
                                    row[fname] = row[fname][:cap].rstrip()
                    sent_meta = metadata.get("tina_sentiment")
                    if isinstance(sent_meta, dict) and isinstance(sent_meta.get("moments"), list):
                        for mom in sent_meta["moments"]:
                            if isinstance(mom, dict) and isinstance(mom.get("reason"), str) and len(mom["reason"]) > cap:
                                mom["reason"] = mom["reason"][:cap].rstrip()
                for drop_key in ("tina_sentiment", "tina_summary_claims", "tina_questions", "tina_chapters"):
                    if _meta_bytes(metadata) <= 14_000:
                        break
                    if metadata.get(drop_key) is not None:
                        metadata.pop(drop_key, None)
            if metadata:
                annotate_body["metadata"] = metadata
        status, _ = common.http(
            "POST", f"{common.meetings_door()}/meetings/{mid}/annotate",
            {"X-API-Key": common.user_api_key(uid)}, annotate_body)
        if status == 413 and "metadata" in annotate_body:
            # If caller's pre-existing metadata leaves too little room for all 5 recap keys, try saving
            # only the core decisions + action items before falling back to summary-only.
            core_meta = {
                k: annotate_body["metadata"][k]
                for k in ("tina_decisions", "tina_action_items")
                if k in annotate_body["metadata"]
            }
            if core_meta and core_meta != annotate_body["metadata"]:
                status, _ = common.http(
                    "POST", f"{common.meetings_door()}/meetings/{mid}/annotate",
                    {"X-API-Key": common.user_api_key(uid)}, {"summary": report, "metadata": core_meta})
            if status == 413:
                status, _ = common.http(
                    "POST", f"{common.meetings_door()}/meetings/{mid}/annotate",
                    {"X-API-Key": common.user_api_key(uid)}, {"summary": report})
        if status != 200:
            raise StepError("Cannot save meeting summary", retryable=status >= 500)
        ctx.scratch["summary_saved"] = True
        ctx.checkpoint()

    base = common.UI_URL
    parsed = urlsplit(base)
    if parsed.scheme not in ("https", "http") or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise StepError("TINA_UI_URL must be an absolute HTTP(S) application URL", retryable=False)
    sent = ctx.scratch.setdefault("sent", [])
    drops = ctx.scratch.setdefault("drops", [])
    links = ctx.scratch.setdefault("links", {})
    failed = 0
    errors = set()
    for address in recipients:
        if address in sent:
            continue
        try:
            if address not in links:
                token = "" if address == organizer else meeting.mint_transcript_share(
                    uid, mid, address, include_recordings=True)
                query = f"?{urlencode({'tshare': token})}" if token else ""
                links[address] = f"{base}/meetings/{mid}{query}"
                ctx.checkpoint()
            link = links[address]
            subject, body = mailtext.render("meeting-followup", uid, {
                "meeting": title,
                "summary_link": link + f"#meeting-summary-{mid}",
                "recording_link": link + f"#meeting-recording-{mid}",
            })
            html_body = render_followup(
                subject,
                title,
                body,
                link + f"#meeting-summary-{mid}",
                link + f"#meeting-recording-{mid}",
                organizer_name=organizer_name,
                organizer_email=organizer,
                meeting_time=meeting_time,
                calendar_day=calendar_day,
                report=report,
                insights=insights,
                app_link=base,
                settings_link=f"{base}/?nav=settings&settingsSection=account",
            )
            message_id = notify(address, " ".join(subject.split()), body, html_body=html_body)
            # shortcut: SMTP cannot deduplicate a crash after acceptance; use an idempotent provider if required.
            sent.append(address)
            drops.append({"to": address, "link": link, "message_id": message_id})
        except Exception as exc:
            # Keep recipient details, restricted tokens and provider errors out of the reaction error.
            failed += 1
            errors.add(type(exc).__name__)
        ctx.checkpoint()
    if failed:
        raise StepError(f"Meeting follow-up pending for {failed} recipient(s): {', '.join(sorted(errors))}")
    if attendance_retryable:
        raise StepError("Meeting follow-up is waiting for Google attendance lookup")
    result = {"sent": len(sent), "to": list(sent), "drops": list(drops),
              "organizer": organizer, "participants": participants,
              "title": title, "link": links.get(organizer), "owner_link": links.get(organizer),
              "message_id": drops[0]["message_id"] if drops else None, "followup": "on"}
    if platform == "google_meet":
        result["attendance_lookup"] = attendance_lookup
    return Done(result)
