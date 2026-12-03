"""Owner-authorized, durable English translations; raw/canonical transcripts are read-only.

Clients advance ready phrases per POST while a translated view is open. SQLite
leases deduplicate concurrent web/extension requests, including separate API processes.
Phrase failures back off independently; service failures cool down the owner's translations.
GET never invokes inference.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Annotated

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from control_plane.meeting_knowledge import meeting_get
from shared.translation_prompt import (
    MAX_USER_GLOSSARY_TERMS,
    extract_meeting_context,
    normalize_glossary_terms,
)
from shared.translation_text import TRANSLATION_FAILURE_STATUS, visible_translation
from shared.translation_groups import TAIL_QUIET_SECONDS, phrases, source_fingerprint, tail_fingerprint


class Advance(BaseModel):
    model_config = ConfigDict(extra='forbid')
    retry: bool = False
    segment_ids: list[str] = Field(default_factory=list, max_length=128)


class GlossaryUpdate(BaseModel):
    model_config = ConfigDict(extra='forbid')
    terms: list[Annotated[str, Field(max_length=128)]] | None = Field(default=None, max_length=128)
    text: str | None = Field(default=None, max_length=4096)


MAX_PHRASE_FAILURES = 3
MAX_BATCH_PHRASES = 4
BATCH_SEPARATOR = '\n<<<TINA_PHRASE_BOUNDARY>>>\n'
SERVICE_FAILURES = {'auth', 'configuration', 'rate_limit', 'unavailable'}
DRAFT_TTL_SECONDS = 90.0
MAX_EPHEMERAL_DRAFTS = 512
MIN_DRAFT_SOURCE_CHARS = 4


def retry_delay(failures):
    return (15, 60, 300)[min(failures, 3) - 1]


def cached_text(saved, group):
    if not group['ready'] or not saved:
        return None
    fingerprints = {source_fingerprint(group)}
    if all(member.get('revision', 0) == 0 for member in group['members']):
        # Existing unedited phrase results predate revision-bearing source members.
        legacy = {**group, 'members': [{'segment_id': m['segment_id'], 'source_text': m['source_text']}
                                     for m in group['members']]}
        fingerprints.add(source_fingerprint(legacy))
    if saved['source_hash'] not in fingerprints:
        return None
    try:
        return visible_translation(saved['translated'])
    except ValueError:
        return None


def failure_code(exc):
    if isinstance(exc, HTTPException):
        return {401: 'auth', 403: 'auth', 404: 'configuration', 429: 'rate_limit',
                422: 'invalid_translation', 400: 'request_rejected', 408: 'timeout',
                504: 'timeout'}.get(exc.status_code, 'unavailable')
    return 'invalid_translation' if isinstance(exc, ValueError) else 'unavailable'


class TranslationStore:
    def __init__(self, path: Path):
        self.path = path
        self._draft_lock = threading.Lock()
        self._drafts: dict[tuple[str, int, str], tuple[str, str, float]] = {}
        self._draft_attempted: dict[tuple[str, int, str], tuple[str, float]] = {}
        self._draft_inflight: dict[tuple[str, int, str, str], float] = {}

    def _evict_dict_locked(self, table: dict, now: float) -> None:
        if len(table) < MAX_EPHEMERAL_DRAFTS:
            return
        cutoff = now - DRAFT_TTL_SECONDS
        expired = [k for k, v in table.items() if v[-1] < cutoff]
        for k in expired:
            table.pop(k, None)
        if len(table) >= MAX_EPHEMERAL_DRAFTS:
            oldest = min(table.items(), key=lambda item: item[1][-1])[0]
            table.pop(oldest, None)

    def store_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, translated: str) -> None:
        """Store an ephemeral live-tail draft translation in memory (never written to SQLite cache)."""
        try:
            clean = visible_translation(translated)
        except ValueError:
            return
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            if key not in self._drafts:
                self._evict_dict_locked(self._drafts, now)
            self._drafts[key] = (source_hash, clean, now)

    def get_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> str | None:
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            entry = self._drafts.get(key)
            if entry is None:
                return None
            stored_hash, translated, stored_at = entry
            if now - stored_at > DRAFT_TTL_SECONDS:
                self._drafts.pop(key, None)
                return None
            if stored_hash != source_hash:
                return None
            return translated

    def needs_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> bool:
        """True only if no draft exists, is in-flight, or was already attempted for this exact source_hash."""
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            started = self._draft_inflight.get((owner, meeting, phrase, source_hash))
            if started is not None:
                if now - started <= DRAFT_TTL_SECONDS:
                    return False
                self._draft_inflight.pop((owner, meeting, phrase, source_hash), None)
            cached = self._drafts.get(key)
            if cached is not None and cached[0] == source_hash and now - cached[2] <= DRAFT_TTL_SECONDS:
                return False
            attempted = self._draft_attempted.get(key)
            if attempted is not None:
                if now - attempted[1] > DRAFT_TTL_SECONDS:
                    self._draft_attempted.pop(key, None)
                elif attempted[0] == source_hash:
                    return False
            return True

    def claim_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> bool:
        """Atomically claim one ephemeral draft attempt for ``source_hash`` (dedups concurrent tabs & failures)."""
        now = time.time()
        key = (owner, meeting, phrase)
        inflight_key = (owner, meeting, phrase, source_hash)
        with self._draft_lock:
            started = self._draft_inflight.get(inflight_key)
            if started is not None and now - started <= DRAFT_TTL_SECONDS:
                return False
            cached = self._drafts.get(key)
            if cached is not None and cached[0] == source_hash and now - cached[2] <= DRAFT_TTL_SECONDS:
                return False
            attempted = self._draft_attempted.get(key)
            if attempted is not None and attempted[0] == source_hash and now - attempted[1] <= DRAFT_TTL_SECONDS:
                return False
            if key not in self._draft_attempted:
                self._evict_dict_locked(self._draft_attempted, now)
            self._draft_attempted[key] = (source_hash, now)
            self._draft_inflight[inflight_key] = now
            return True

    def finish_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, translated: str | None) -> None:
        with self._draft_lock:
            self._draft_inflight.pop((owner, meeting, phrase, source_hash), None)
        if isinstance(translated, str) and translated.strip():
            self.store_draft(owner, meeting, phrase, source_hash, translated)

    def clear_draft(self, owner: str, meeting: int, phrase: str) -> None:
        key = (owner, meeting, phrase)
        with self._draft_lock:
            self._drafts.pop(key, None)
            self._draft_attempted.pop(key, None)

    def clear_owner_drafts(self, owner: str) -> None:
        """Drop all in-memory ephemeral drafts for ``owner`` (e.g. after updating Word List mid-meeting)."""
        with self._draft_lock:
            for k in [k for k in self._drafts if k[0] == owner]:
                self._drafts.pop(k, None)
            for k in [k for k in self._draft_attempted if k[0] == owner]:
                self._draft_attempted.pop(k, None)
            for k in [k for k in self._draft_inflight if k[0] == owner]:
                self._draft_inflight.pop(k, None)

    @contextmanager
    def connect(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.executescript('''
            CREATE TABLE IF NOT EXISTS phrase_translations (
                owner TEXT, meeting INTEGER, phrase TEXT, source_hash TEXT, translated TEXT,
                PRIMARY KEY(owner, meeting, phrase));
            CREATE TABLE IF NOT EXISTS translation_tails (
                owner TEXT, meeting INTEGER, source_hash TEXT, observed_at REAL,
                PRIMARY KEY(owner, meeting));
            CREATE TABLE IF NOT EXISTS translation_jobs (
                owner TEXT, meeting INTEGER, token TEXT DEFAULT '', lease REAL DEFAULT 0,
                failures INTEGER DEFAULT 0, retry_at REAL DEFAULT 0,
                PRIMARY KEY(owner, meeting));
            CREATE TABLE IF NOT EXISTS translation_phrase_attempts (
                owner TEXT, meeting INTEGER, phrase TEXT, source_hash TEXT,
                attempts INTEGER DEFAULT 0, failures INTEGER DEFAULT 0,
                retry_at REAL DEFAULT 0, error_code TEXT DEFAULT '',
                PRIMARY KEY(owner, meeting, phrase));
            CREATE TABLE IF NOT EXISTS translation_services (
                owner TEXT PRIMARY KEY, failures INTEGER DEFAULT 0, retry_at REAL DEFAULT 0,
                error_code TEXT DEFAULT '', generation INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS translation_glossary (
                owner TEXT PRIMARY KEY,
                terms_json TEXT NOT NULL DEFAULT '[]',
                updated_at REAL NOT NULL DEFAULT 0);
        ''')
        try:
            if connection.execute('PRAGMA user_version').fetchone()[0] < 1:
                connection.execute('BEGIN IMMEDIATE')
                # Another API process may have migrated while this connection waited.
                if connection.execute('PRAGMA user_version').fetchone()[0] < 1:
                    columns = {row['name'] for row in connection.execute('PRAGMA table_info(translation_jobs)')}
                    for name, definition in (('phrase', "TEXT DEFAULT ''"), ('source_hash', "TEXT DEFAULT ''"),
                                             ('service_generation', 'INTEGER DEFAULT 0')):
                        if name not in columns:
                            connection.execute(f'ALTER TABLE translation_jobs ADD COLUMN {name} {definition}')
                    # Legacy errors have no phrase identity/type. Preserve their remaining
                    # cooldown as a conservative owner service failure, and preserve leases.
                    for row in connection.execute('SELECT owner, MAX(retry_at) AS retry_at, MAX(failures) AS failures FROM translation_jobs WHERE retry_at > 0 GROUP BY owner').fetchall():
                        connection.execute('INSERT OR IGNORE INTO translation_services(owner, failures, retry_at, error_code) VALUES (?,?,?,?)',
                                           (row['owner'], row['failures'], row['retry_at'], 'unavailable'))
                    connection.execute('UPDATE translation_jobs SET failures=0, retry_at=0')
                    connection.execute('PRAGMA user_version=1')
                connection.commit()
            yield connection
        finally:
            connection.close()

    def observe(self, owner, meeting, segments):
        """Use observed stability, not capture wall time: delayed ASR must still be buffered."""
        digest, now = tail_fingerprint(segments), time.time()
        with self.connect() as db:
            db.execute('''INSERT INTO translation_tails VALUES (?,?,?,?)
                          ON CONFLICT(owner, meeting) DO UPDATE SET
                          source_hash=excluded.source_hash, observed_at=excluded.observed_at
                          WHERE translation_tails.source_hash != excluded.source_hash''',
                       (owner, meeting, digest, now))

    def snapshot(self, owner, meeting, segments, live=False, *, draft_enabled=False):
        with self.connect() as db:
            db.execute('BEGIN')
            cached = {row['phrase']: row for row in db.execute(
                'SELECT * FROM phrase_translations WHERE owner=? AND meeting=?', (owner, meeting))}
            attempts = {row['phrase']: row for row in db.execute(
                'SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=?', (owner, meeting))}
            job = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            tail = db.execute('SELECT * FROM translation_tails WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            service = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            db.commit()
        now = time.time()
        tail_ready = not live or bool(tail and tail['source_hash'] == tail_fingerprint(segments)
                                      and now - tail['observed_at'] >= TAIL_QUIET_SECONDS)
        rows = []
        running = bool(job and job['lease'] > now)
        running_phrases = set()
        if running and job['phrase']:
            try:
                parsed_running = json.loads(job['phrase']) if job['phrase'].startswith('{') else None
            except ValueError:
                parsed_running = None
            if isinstance(parsed_running, dict):
                running_phrases = {(pid, shash) for pid, shash in parsed_running.items()}
            else:
                running_phrases = {(job['phrase'], job['source_hash'])}
        for group in phrases(segments, tail_ready=tail_ready):
            digest = source_fingerprint(group)
            attempt = attempts.get(group['group_id'])
            if attempt and attempt['source_hash'] != digest:
                attempt = None
            translated = cached_text(cached.get(group['group_id']), group)
            status = 'pending'
            if translated:
                status = 'complete'
                self.clear_draft(owner, meeting, group['group_id'])
            elif not group['ready']:
                status = 'waiting'
            elif (group['group_id'], digest) in running_phrases:
                status = 'running'
            elif attempt and attempt['failures'] >= MAX_PHRASE_FAILURES:
                status = 'failed'
            elif attempt and attempt['retry_at'] > now:
                status = 'retrying'
            display_translated = translated
            if display_translated is None and live and status in ('waiting', 'pending', 'running'):
                # Surface matching ephemeral live-tail draft without counting it as finalized/complete.
                display_translated = self.get_draft(owner, meeting, group['group_id'], digest)
            row = {**group, 'translated_text': display_translated, 'status': status,
                   'attempts': attempt['attempts'] if attempt else 0,
                   'retry_after': max(0, int(attempt['retry_at'] - now) + 1) if status == 'retrying' else 0}
            if attempt and attempt['error_code'] and status in ('pending', 'retrying', 'failed'):
                row['error_code'] = attempt['error_code']
            rows.append(row)
        pending = sum(row['status'] != 'complete' for row in rows)
        service_paused = bool(service and service['retry_at'] > now)
        has_undrafted_tail = bool(
            live
            and draft_enabled
            and any(
                row['status'] == 'waiting'
                and row['translated_text'] is None
                and len(row['source_text'].strip()) >= MIN_DRAFT_SOURCE_CHARS
                and self.needs_draft(owner, meeting, row['group_id'], source_fingerprint(row))
                for row in rows
            )
        )
        eligible = any(row['status'] == 'pending' for row in rows) or has_undrafted_tail
        blocked = [row for row in rows if row['status'] in ('retrying', 'failed')]
        paused = service_paused or (not eligible and bool(blocked))
        wait = max(0, int(service['retry_at'] - now) + 1) if service_paused else min(
            (row['retry_after'] or 300 for row in blocked), default=0)
        return {'version': 'meeting-translation.v2', 'meeting_id': meeting, 'target_language': 'en',
                'status': 'complete' if not pending else 'running' if running else 'paused' if paused else 'pending',
                'retry_after': wait if paused and pending else 0,
                'can_advance': bool(eligible and not running and not service_paused),
                **({'service_error': service['error_code']} if service_paused and pending else {}),
                'total': len(rows), 'completed': len(rows) - pending, 'groups': rows}

    def claim_batch(self, owner, meeting, groups, retry=False, limit=MAX_BATCH_PHRASES):
        now, token = time.time(), uuid.uuid4().hex
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR IGNORE INTO translation_jobs(owner, meeting) VALUES (?,?)', (owner, meeting))
            row = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            db.execute('INSERT OR IGNORE INTO translation_services(owner) VALUES (?)', (owner,))
            service = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            if row['lease'] > now or (service['retry_at'] > now and not retry):
                db.commit()
                return None
            cached = {item['phrase']: item for item in db.execute(
                'SELECT * FROM phrase_translations WHERE owner=? AND meeting=?', (owner, meeting))}
            attempts = {item['phrase']: item for item in db.execute(
                'SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=?', (owner, meeting))}
            candidates = []
            for index, group in enumerate(groups):
                if not group['ready'] or cached_text(cached.get(group['group_id']), group):
                    continue
                attempt = attempts.get(group['group_id'])
                if attempt and attempt['source_hash'] != source_fingerprint(group):
                    attempt = None
                if not retry and attempt and (attempt['retry_at'] > now or attempt['failures'] >= MAX_PHRASE_FAILURES):
                    continue
                candidates.append((0 if retry and attempt and attempt['error_code'] else 1, index, group, attempt))
            if not candidates:
                db.commit()
                return None
            candidates.sort(key=lambda item: item[:2])
            selected = candidates[:max(1, limit)]
            # If the top candidate previously had an error (e.g., retry or recovering from failure),
            # isolate it in a single-phrase claim so a poison phrase cannot fail healthy siblings.
            if len(selected) > 1 and any(item[3] and item[3]['error_code'] for item in selected):
                if selected[0][3] and selected[0][3]['error_code']:
                    selected = [selected[0]]
                else:
                    selected = [item for item in selected if not (item[3] and item[3]['error_code'])]
            claimed_groups = []
            phrase_map = {}
            for _, _, group, attempt in selected:
                digest = source_fingerprint(group)
                claimed_groups.append(group)
                phrase_map[group['group_id']] = digest
                db.execute('INSERT OR REPLACE INTO translation_phrase_attempts VALUES (?,?,?,?,?,?,?,?)',
                           (owner, meeting, group['group_id'], digest, (attempt['attempts'] if attempt else 0) + 1,
                            attempt['failures'] if attempt else 0, 0, 'interrupted'))
            if len(claimed_groups) == 1:
                job_phrase = claimed_groups[0]['group_id']
                job_hash = phrase_map[job_phrase]
            else:
                job_phrase = json.dumps(phrase_map, sort_keys=True)
                job_hash = 'batch'
            db.execute('UPDATE translation_jobs SET token=?, lease=?, phrase=?, source_hash=?, service_generation=? WHERE owner=? AND meeting=?',
                       (token, now + 120, job_phrase, job_hash, service['generation'], owner, meeting))
            db.commit()
        return token, claimed_groups

    def claim(self, owner, meeting, groups, retry=False):
        claimed = self.claim_batch(owner, meeting, groups, retry=retry, limit=1)
        if not claimed:
            return None
        token, claimed_groups = claimed
        return token, claimed_groups[0]

    def finish_batch(self, owner, meeting, token, results):
        """Finalize a single-phrase or multi-phrase translation lease atomically.
        `results` is a list of `(group, translated, error_code, current)` tuples.
        """
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            job = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            if not job or job['token'] != token or job['lease'] <= time.time():
                db.commit()
                return
            if job['phrase'].startswith('{'):
                try:
                    leased_map = json.loads(job['phrase'])
                except ValueError:
                    leased_map = {}
            else:
                leased_map = {job['phrase']: job['source_hash']}
            service = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            service_failed = False
            any_succeeded = False
            for group, translated, error_code, current in results:
                digest = source_fingerprint(group)
                if leased_map.get(group['group_id']) != digest:
                    continue
                attempt = db.execute('SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=? AND phrase=?',
                                     (owner, meeting, group['group_id'])).fetchone()
                if error_code in SERVICE_FAILURES:
                    if not service_failed:
                        service_failed = True
                        failures = service['failures'] + 1
                        db.execute('UPDATE translation_services SET failures=?, retry_at=?, error_code=?, generation=generation+1 WHERE owner=?',
                                   (failures, time.time() + retry_delay(failures), error_code, owner))
                    db.execute('UPDATE translation_phrase_attempts SET error_code=? WHERE owner=? AND meeting=? AND phrase=?',
                               (error_code, owner, meeting, group['group_id']))
                elif current and translated:
                    any_succeeded = True
                    db.execute('INSERT OR REPLACE INTO phrase_translations VALUES (?,?,?,?,?)',
                               (owner, meeting, group['group_id'], digest, translated))
                    db.execute('UPDATE translation_phrase_attempts SET failures=0, retry_at=0, error_code=? WHERE owner=? AND meeting=? AND phrase=?',
                               ('', owner, meeting, group['group_id']))
                elif current:
                    failures = (attempt['failures'] if attempt else 0) + 1
                    code = error_code if error_code in TRANSLATION_FAILURE_STATUS else 'invalid_translation'
                    db.execute('UPDATE translation_phrase_attempts SET failures=?, retry_at=?, error_code=? WHERE owner=? AND meeting=? AND phrase=?',
                               (failures, time.time() + retry_delay(failures), code, owner, meeting, group['group_id']))
            if any_succeeded and not service_failed:
                # An older in-flight success must not undo a newer failure from another meeting.
                db.execute('UPDATE translation_services SET failures=0, retry_at=0, error_code=? WHERE owner=? AND generation=?',
                           ('', owner, job['service_generation']))
            db.execute('UPDATE translation_jobs SET token=?, lease=0, phrase=?, source_hash=? WHERE owner=? AND meeting=?',
                       ('', '', '', owner, meeting))
            db.commit()

    def finish(self, owner, meeting, token, group, translated, error_code=None, *, current=True):
        self.finish_batch(owner, meeting, token, [(group, translated, error_code, current)])

    def get_glossary(self, owner: str) -> tuple[list[str], float | None]:
        with self.connect() as db:
            row = db.execute(
                'SELECT terms_json, updated_at FROM translation_glossary WHERE owner=?',
                (owner,),
            ).fetchone()
        if not row:
            return [], None
        try:
            parsed = json.loads(row['terms_json'])
        except (TypeError, ValueError):
            parsed = []
        terms = normalize_glossary_terms(parsed if isinstance(parsed, list) else [])
        updated_at = float(row['updated_at']) if row['updated_at'] else None
        return terms, updated_at

    def save_glossary(self, owner: str, raw: list[str] | str | None) -> tuple[list[str], float]:
        terms = normalize_glossary_terms(raw, max_terms=MAX_USER_GLOSSARY_TERMS)
        now = time.time()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute(
                'INSERT OR REPLACE INTO translation_glossary(owner, terms_json, updated_at) VALUES (?,?,?)',
                (owner, json.dumps(terms, ensure_ascii=False), now),
            )
            db.commit()
        return terms, now

    def add_glossary_terms(self, owner: str, raw: list[str] | str | None) -> tuple[list[str], float, int]:
        incoming = normalize_glossary_terms(raw, max_terms=MAX_USER_GLOSSARY_TERMS)
        now = time.time()
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                'SELECT terms_json, updated_at FROM translation_glossary WHERE owner=?',
                (owner,),
            ).fetchone()
            existing: list[str] = []
            prev_ts = float(row['updated_at']) if row and row['updated_at'] else None
            if row:
                try:
                    parsed = json.loads(row['terms_json'])
                    if isinstance(parsed, list):
                        existing = normalize_glossary_terms(parsed, max_terms=MAX_USER_GLOSSARY_TERMS)
                except (TypeError, ValueError):
                    existing = []
            merged = normalize_glossary_terms(existing + incoming, max_terms=MAX_USER_GLOSSARY_TERMS)
            added = max(0, len(merged) - len(existing))
            if added > 0 or row is None:
                db.execute(
                    'INSERT OR REPLACE INTO translation_glossary(owner, terms_json, updated_at) VALUES (?,?,?)',
                    (owner, json.dumps(merged, ensure_ascii=False), now),
                )
                db.commit()
                return merged, now, added
            db.commit()
            return merged, (prev_ts or now), 0


def register(app, subject_of, root: Path, meeting_api_url: str, complete, *, draft_complete=None, draft_enabled_check=None):
    # Outside workspace Git trees; persisted by the existing agent workspace volume.
    store = TranslationStore(root / '.meeting-translations' / 'translations.sqlite3')

    def is_draft_enabled() -> bool:
        if draft_complete is None:
            return False
        if draft_enabled_check is not None:
            try:
                return bool(draft_enabled_check())
            except Exception:  # noqa: BLE001
                return False
        return True

    def load(request, meeting_id, *, include_context: bool = True):
        if meeting_id < 1:
            raise HTTPException(422, 'Invalid meeting')
        subject = subject_of(request)
        canonical = meeting_get(meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}/canonical')
        meeting = meeting_get(meeting_api_url, subject, meeting_id, f'/meetings/{meeting_id}')
        segments = [row for row in canonical.get('segments', [])
                    if row.get('segment_id') and row.get('completed') is not False and row.get('text', '').strip()]
        # The canonical contract bounds the archive; reject unsupported inputs before inference.
        if len(segments) > 2000 or any(len(row['text']) > 10000 for row in segments):
            raise HTTPException(413, 'Transcript exceeds translation limits')
        segments.sort(key=lambda row: row.get('start_ms', 0))
        live = meeting.get('status') not in {'completed', 'stopped', 'failed', 'past', 'cancelled'}
        store.observe(subject, meeting_id, segments)
        meeting_ctx = None
        if include_context:
            user_terms, _ = store.get_glossary(subject)
            meeting_ctx = extract_meeting_context(meeting, segments, user_glossary=user_terms)
        return subject, segments, live, meeting_ctx

    @app.get('/api/translation-glossary')
    def read_glossary(request: Request):
        subject = subject_of(request)
        terms, updated_at = store.get_glossary(subject)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at}

    @app.put('/api/translation-glossary')
    def write_glossary(request: Request, body: GlossaryUpdate):
        subject = subject_of(request)
        raw = body.terms if body.terms is not None else (body.text or '')
        terms, updated_at = store.save_glossary(subject, raw)
        store.clear_owner_drafts(subject)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at}

    @app.post('/api/translation-glossary/terms')
    def append_glossary_terms(request: Request, body: GlossaryUpdate):
        subject = subject_of(request)
        raw = body.terms if body.terms is not None else (body.text or '')
        terms, updated_at, added = store.add_glossary_terms(subject, raw)
        if added > 0:
            store.clear_owner_drafts(subject)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at, 'added': added}

    @app.get('/api/meeting-translations/{meeting_id}')
    def read(request: Request, meeting_id: int):
        subject, segments, live, _ = load(request, meeting_id, include_context=False)  # Reauthorize without reading glossary on GET poll.
        return store.snapshot(subject, meeting_id, segments, live, draft_enabled=is_draft_enabled())

    def _maybe_draft_waiting_tail(request, subject, meeting_id, state, live, meeting_ctx):
        if not (live and is_draft_enabled()):
            return
        waiting_tails = [
            row for row in state['groups']
            if row['status'] == 'waiting'
            and row['translated_text'] is None
            and len(row['source_text'].strip()) >= MIN_DRAFT_SOURCE_CHARS
        ]
        if not waiting_tails:
            return
        tail = waiting_tails[-1]
        digest = source_fingerprint(tail)
        if not store.claim_draft(subject, meeting_id, tail['group_id'], digest):
            return
        draft_text = None
        try:
            draft_text = draft_complete(
                request,
                tail['source_text'],
                speaker=tail.get('speaker_name') or tail.get('speaker_id') or '',
                meeting_context=meeting_ctx,
            )
        except Exception:  # noqa: BLE001 — ephemeral draft failures stay silent and never pause durable translation
            draft_text = None
        finally:
            store.finish_draft(subject, meeting_id, tail['group_id'], digest, draft_text)

    @app.post('/api/meeting-translations/{meeting_id}')
    def advance(request: Request, meeting_id: int, body: Advance):
        subject, segments, live, meeting_ctx = load(request, meeting_id)
        draft_on = is_draft_enabled()
        state = store.snapshot(subject, meeting_id, segments, live, draft_enabled=draft_on)
        priority = {sid: index for index, sid in enumerate(body.segment_ids) if len(sid) <= 512}
        pending = [row for row in state['groups'] if row['ready'] and row['status'] != 'complete']
        if not pending:
            if live and draft_on:
                _maybe_draft_waiting_tail(request, subject, meeting_id, state, live, meeting_ctx)
                return store.snapshot(subject, meeting_id, segments, live, draft_enabled=draft_on)
            return state
        # Rendered live turns may be a tail of the archive. Show their translations before backfill.
        has_priority = bool(priority) and any(
            any(member['segment_id'] in priority for member in row['members']) for row in pending
        )
        pending.sort(key=lambda row: min((priority.get(member['segment_id'], len(priority)) for member in row['members']), default=len(priority)))
        if getattr(complete, 'supports_batch', False):
            if has_priority:
                in_view = sum(1 for row in pending if any(member['segment_id'] in priority for member in row['members']))
                batch_limit = min(MAX_BATCH_PHRASES, max(1, in_view))
            else:
                batch_limit = MAX_BATCH_PHRASES
        else:
            batch_limit = 1
        claimed = store.claim_batch(subject, meeting_id, pending, body.retry, limit=batch_limit)
        if not claimed:
            return store.snapshot(subject, meeting_id, segments, live, draft_enabled=draft_on)
        token, claimed_groups = claimed
        results_by_id = {}
        group_index_by_id = {row['group_id']: idx for idx, row in enumerate(state['groups'])}
        def _context_for(target_group):
            idx = group_index_by_id.get(target_group['group_id'], 0)
            ctx = []
            for prev in state['groups'][max(0, idx - 2):idx]:
                if prev.get('status') != 'complete':
                    continue
                raw_translated = prev.get('translated_text')
                if not raw_translated:
                    continue
                try:
                    clean_translated = visible_translation(raw_translated)
                except ValueError:
                    continue
                ctx.append({
                    'speaker': prev.get('speaker_name') or prev.get('speaker_id') or '',
                    'source': prev['source_text'],
                    'translated': clean_translated,
                })
            return ctx
        def _following_for(last_group):
            idx = group_index_by_id.get(last_group['group_id'], -1)
            if idx < 0 or idx + 1 >= len(state['groups']):
                return None
            nxt = state['groups'][idx + 1]
            src = (nxt.get('source_text') or '').strip()
            return [src[:400]] if src else None
        def _call_complete(text_payload, *, context=None, speaker='', following=None):
            if getattr(complete, 'supports_meeting_context', False):
                return complete(
                    request, text_payload, context=context, speaker=speaker,
                    meeting_context=meeting_ctx, following=following,
                )
            if getattr(complete, 'supports_context', False):
                return complete(request, text_payload, context=context, speaker=speaker)
            return complete(request, text_payload)
        can_join_batch = (
            getattr(complete, 'supports_batch', False)
            and len(claimed_groups) > 1
            and all(BATCH_SEPARATOR not in row['source_text'] for row in claimed_groups)
        )
        if can_join_batch:
            joined_source = BATCH_SEPARATOR.join(row['source_text'] for row in claimed_groups)
            try:
                candidate = _call_complete(
                    joined_source,
                    context=_context_for(claimed_groups[0]),
                    speaker=claimed_groups[0].get('speaker_name') or claimed_groups[0].get('speaker_id') or '',
                    following=_following_for(claimed_groups[-1]),
                )
                if not isinstance(candidate, str):
                    raise ValueError('Invalid translation')
                parts = candidate.split(BATCH_SEPARATOR)
                if len(parts) != len(claimed_groups):
                    raise ValueError('Invalid batch translation count')
                for missing, part in zip(claimed_groups, parts):
                    results_by_id[missing['group_id']] = (visible_translation(part), None)
            except Exception as exc:
                code = failure_code(exc)
                if code in SERVICE_FAILURES:
                    results_by_id[claimed_groups[0]['group_id']] = (None, code)
                else:
                    can_join_batch = False
                    results_by_id.clear()
        if not can_join_batch:
            for missing in claimed_groups:
                translated, error = None, None
                try:
                    candidate = _call_complete(
                        missing['source_text'],
                        context=_context_for(missing),
                        speaker=missing.get('speaker_name') or missing.get('speaker_id') or '',
                        following=_following_for(missing),
                    )
                    if not isinstance(candidate, str):
                        raise ValueError('Invalid translation')
                    translated = visible_translation(candidate)
                except Exception as exc:  # Provider details, credentials and transcript stay private.
                    error = failure_code(exc)
                results_by_id[missing['group_id']] = (translated, error)
                if error in SERVICE_FAILURES:
                    break
        current_by_id = {}
        try:
            # Reauthorize and reread after inference: edits, deletion or regrouping
            # while a model was running must not publish an old response.
            _, segments, live, meeting_ctx = load(request, meeting_id, include_context=live and draft_on)
            latest = store.snapshot(subject, meeting_id, segments, live, draft_enabled=draft_on)
            latest_ready = {row['group_id']: source_fingerprint(row) for row in latest['groups'] if row['ready']}
            for missing in claimed_groups:
                if missing['group_id'] in results_by_id:
                    current_by_id[missing['group_id']] = latest_ready.get(missing['group_id']) == source_fingerprint(missing)
        finally:
            batch_outcomes = [
                (missing, *results_by_id[missing['group_id']], current_by_id.get(missing['group_id'], False))
                for missing in claimed_groups if missing['group_id'] in results_by_id
            ]
            store.finish_batch(subject, meeting_id, token, batch_outcomes)
        updated = store.snapshot(subject, meeting_id, segments, live, draft_enabled=draft_on)
        if live and draft_on and not any(row['status'] == 'pending' for row in updated['groups']):
            _maybe_draft_waiting_tail(request, subject, meeting_id, updated, live, meeting_ctx)
            updated = store.snapshot(subject, meeting_id, segments, live, draft_enabled=draft_on)
        return updated

    return store
