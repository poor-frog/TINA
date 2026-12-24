"""Owner-authorized, durable English translations; raw/canonical transcripts are read-only.

Clients advance ready phrases per POST while a translated view is open. SQLite
leases deduplicate concurrent web/extension requests, including separate API processes.
Phrase failures back off independently; service failures cool down the owner's translations.
GET never invokes inference.
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime
import json
import math
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Annotated

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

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
LIVE_PARTIAL_GROUP_PREFIX = 'live:'
MAX_LIVE_PARTIAL_GROUPS = 16
MAX_DRAFTS_PER_ADVANCE = 6
STREAM_KEEPALIVE_SECONDS = 15.0
STREAM_MAX_LIFETIME_SECONDS = 600.0
STREAM_DEBOUNCE_SECONDS = 0.04
STREAM_POLL_CHECK_SECONDS = 1.0


def _snapshot_digest(snap: dict) -> str:
    return json.dumps({
        'status': snap.get('status'),
        'completed': snap.get('completed'),
        'total': snap.get('total'),
        'can_advance': snap.get('can_advance'),
        'retry_after': snap.get('retry_after'),
        'service_error': snap.get('service_error'),
        'groups': [
            [g.get('group_id'), g.get('status'), g.get('ready'), g.get('source_text'), g.get('translated_text')]
            for g in (snap.get('groups') or [])
        ],
    }, ensure_ascii=False, separators=(',', ':'))


def _parse_epoch_ms(value, fallback_seconds=None) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return float(value * 1000.0 if 0 < value < 100_000_000_000 else value)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
            return float(parsed.timestamp() * 1000.0)
        except ValueError:
            pass
    if isinstance(fallback_seconds, (int, float)) and not isinstance(fallback_seconds, bool) and math.isfinite(fallback_seconds):
        return float(fallback_seconds * 1000.0 if 0 <= fallback_seconds < 100_000_000 else fallback_seconds)
    return 0.0


def _live_partial_groups(raw_segments, canonical_ids: set[str]) -> list[dict]:
    """Build ephemeral waiting groups for live Redis segments not yet flushed into canonical Postgres.

    Covers BOTH in-flight (`completed=False`) partial ASR AND newly finalized (`completed=True`)
    segments sitting inside db_writer's immutability window so live translation has zero 30s gap.
    """
    if not isinstance(raw_segments, list):
        return []
    partials = []
    for row in raw_segments:
        if not isinstance(row, dict):
            continue
        sid = row.get('segment_id')
        if not isinstance(sid, str) or not sid or len(sid) > 512 or sid in canonical_ids:
            continue
        raw_text = row.get('canonical_text') if isinstance(row.get('canonical_text'), str) else row.get('text')
        if not isinstance(raw_text, str):
            continue
        clean = raw_text.strip()
        if len(clean) < MIN_DRAFT_SOURCE_CHARS or len(raw_text) > 10000:
            continue
        raw_rev = row.get('revision')
        revision = raw_rev if isinstance(raw_rev, int) and not isinstance(raw_rev, bool) and raw_rev >= 0 else 0
        start_ms = _parse_epoch_ms(row.get('start_ms') if row.get('start_ms') is not None else row.get('absolute_start_time'), row.get('start'))
        end_ms = _parse_epoch_ms(row.get('end_ms') if row.get('end_ms') is not None else row.get('absolute_end_time'), row.get('end', row.get('start')))
        if end_ms < start_ms:
            end_ms = start_ms
        partials.append({
            'group_id': f'{LIVE_PARTIAL_GROUP_PREFIX}{sid}',
            'members': [{'segment_id': sid, 'source_text': raw_text, 'revision': revision}],
            'source_text': clean,
            'speaker_id': str(row.get('speaker_id') or ''),
            'speaker_name': str(row.get('speaker_name') or row.get('speaker') or ''),
            'start_ms': start_ms,
            'end_ms': end_ms,
            'ready': False,
        })
    partials.sort(key=lambda g: g['start_ms'])
    return partials[-MAX_LIVE_PARTIAL_GROUPS:]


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
    def __init__(self, path: Path, *, service_store: TranslationStore | None = None):
        self.path = path
        self._service_store = service_store
        self._draft_lock = threading.Lock()
        self._drafts: dict[tuple[str, int, str], tuple[str, str, str, float]] = {}
        self._draft_attempted: dict[tuple[str, int, str], tuple[str, float]] = {}
        self._draft_inflight: dict[tuple[str, int, str, str], float] = {}
        self._watch_lock = threading.Lock()
        self._watchers: dict[tuple[str, int], set[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = {}

    def add_watcher(self, owner: str, meeting: int, loop: asyncio.AbstractEventLoop, event: asyncio.Event) -> None:
        key = (owner, meeting)
        with self._watch_lock:
            self._watchers.setdefault(key, set()).add((loop, event))

    def remove_watcher(self, owner: str, meeting: int, loop: asyncio.AbstractEventLoop, event: asyncio.Event) -> None:
        key = (owner, meeting)
        with self._watch_lock:
            bucket = self._watchers.get(key)
            if bucket is not None:
                bucket.discard((loop, event))
                if not bucket:
                    self._watchers.pop(key, None)

    def notify(self, owner: str, meeting: int) -> None:
        with self._watch_lock:
            targets = list(self._watchers.get((owner, meeting), ()))
        for loop, event in targets:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass

    def notify_owner(self, owner: str) -> None:
        with self._watch_lock:
            targets = [item for (o, _m), bucket in self._watchers.items() if o == owner for item in bucket]
        for loop, event in targets:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass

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

    def store_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, translated: str, *, source_text: str = '') -> None:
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
            self._drafts[key] = (source_hash, source_text.strip(), clean, now)
        self.notify(owner, meeting)

    def get_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> str | None:
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            entry = self._drafts.get(key)
            if entry is None:
                return None
            stored_hash, _stored_source, translated, stored_at = entry
            if now - stored_at > DRAFT_TTL_SECONDS:
                self._drafts.pop(key, None)
                return None
            if stored_hash != source_hash:
                return None
            return translated

    def get_display_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, current_source_text: str) -> str | None:
        """Return exact draft or, for a growing live partial, the previous prefix draft to avoid blank flicker."""
        now = time.time()
        key = (owner, meeting, phrase)
        with self._draft_lock:
            entry = self._drafts.get(key)
            if entry is None:
                return None
            stored_hash, stored_source, translated, stored_at = entry
            if now - stored_at > DRAFT_TTL_SECONDS:
                self._drafts.pop(key, None)
                return None
            if stored_hash == source_hash:
                return translated
            if phrase.startswith(LIVE_PARTIAL_GROUP_PREFIX) and stored_source and current_source_text.strip().startswith(stored_source):
                return translated
            return None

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
            if cached is not None and cached[0] == source_hash and now - cached[-1] <= DRAFT_TTL_SECONDS:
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
            if cached is not None and cached[0] == source_hash and now - cached[-1] <= DRAFT_TTL_SECONDS:
                return False
            attempted = self._draft_attempted.get(key)
            if attempted is not None and attempted[0] == source_hash and now - attempted[1] <= DRAFT_TTL_SECONDS:
                return False
            if key not in self._draft_attempted:
                self._evict_dict_locked(self._draft_attempted, now)
            self._draft_attempted[key] = (source_hash, now)
            self._draft_inflight[inflight_key] = now
            return True

    def finish_draft(self, owner: str, meeting: int, phrase: str, source_hash: str, translated: str | None, *, source_text: str = '') -> None:
        with self._draft_lock:
            self._draft_inflight.pop((owner, meeting, phrase, source_hash), None)
        if isinstance(translated, str) and translated.strip():
            self.store_draft(owner, meeting, phrase, source_hash, translated, source_text=source_text)

    def release_draft(self, owner: str, meeting: int, phrase: str, source_hash: str) -> None:
        """Undo an unclaimed batch-draft slot so a fallback single-draft pass can pick it up."""
        key = (owner, meeting, phrase)
        with self._draft_lock:
            self._draft_inflight.pop((owner, meeting, phrase, source_hash), None)
            attempted = self._draft_attempted.get(key)
            if attempted is not None and attempted[0] == source_hash:
                self._draft_attempted.pop(key, None)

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
        self.notify_owner(owner)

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

    def _read_shared_service(self, owner: str) -> dict:
        target = self._service_store or self
        with target.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR IGNORE INTO translation_services(owner) VALUES (?)', (owner,))
            row = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            db.commit()
        return dict(row) if row else {'owner': owner, 'failures': 0, 'retry_at': 0.0, 'error_code': '', 'generation': 0}

    def _record_shared_service_failure(self, owner: str, error_code: str) -> None:
        target = self._service_store or self
        with target.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR IGNORE INTO translation_services(owner) VALUES (?)', (owner,))
            service = db.execute('SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            failures = service['failures'] + 1
            db.execute(
                'UPDATE translation_services SET failures=?, retry_at=?, error_code=?, generation=generation+1 WHERE owner=?',
                (failures, time.time() + retry_delay(failures), error_code, owner),
            )
            db.commit()

    def _clear_shared_service_if_generation(self, owner: str, generation: int) -> None:
        target = self._service_store or self
        with target.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute(
                'UPDATE translation_services SET failures=0, retry_at=0, error_code=? WHERE owner=? AND generation=?',
                ('', owner, generation),
            )
            db.commit()

    def snapshot(self, owner, meeting, segments, live=False, *, draft_enabled=False, live_partials=None, draft_independent=False, target_language='en'):
        with self.connect() as db:
            db.execute('BEGIN')
            cached = {row['phrase']: row for row in db.execute(
                'SELECT * FROM phrase_translations WHERE owner=? AND meeting=?', (owner, meeting))}
            attempts = {row['phrase']: row for row in db.execute(
                'SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=?', (owner, meeting))}
            job = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            tail = db.execute('SELECT * FROM translation_tails WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            service = None if self._service_store is not None else db.execute(
                'SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            db.commit()
        if self._service_store is not None:
            service = self._read_shared_service(owner)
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
        if live and draft_enabled and live_partials:
            for partial in live_partials:
                if len(rows) >= 2000:
                    break
                digest = source_fingerprint(partial)
                display_translated = self.get_display_draft(
                    owner, meeting, partial['group_id'], digest, partial['source_text'],
                )
                rows.append({
                    **partial,
                    'translated_text': display_translated,
                    'status': 'waiting',
                    'attempts': 0,
                    'retry_after': 0,
                })
        pending = sum(row['status'] != 'complete' for row in rows)
        service_paused = bool(service and service['retry_at'] > now)
        has_undrafted_tail = bool(
            live
            and draft_enabled
            and any(
                row['status'] == 'waiting'
                and len(row['source_text'].strip()) >= MIN_DRAFT_SOURCE_CHARS
                and self.needs_draft(owner, meeting, row['group_id'], source_fingerprint(row))
                for row in rows
            )
        )
        has_pending_final = any(row['status'] == 'pending' for row in rows)
        eligible = has_pending_final or has_undrafted_tail
        blocked = [row for row in rows if row['status'] in ('retrying', 'failed')]
        paused = service_paused or (not eligible and bool(blocked))
        wait = max(0, int(service['retry_at'] - now) + 1) if service_paused else min(
            (row['retry_after'] or 300 for row in blocked), default=0)
        can_advance = bool(
            (has_pending_final and not running and not service_paused)
            or (has_undrafted_tail and (draft_independent or (not running and not service_paused)))
        )
        return {'version': 'meeting-translation.v2', 'meeting_id': meeting, 'target_language': target_language,
                'status': 'complete' if not pending else 'running' if running else 'paused' if paused else 'pending',
                'retry_after': wait if paused and pending else 0,
                'can_advance': can_advance,
                **({'service_error': service['error_code']} if service_paused and pending else {}),
                'total': len(rows), 'completed': len(rows) - pending, 'groups': rows}

    def claim_batch(self, owner, meeting, groups, retry=False, limit=MAX_BATCH_PHRASES):
        now, token = time.time(), uuid.uuid4().hex
        shared_service = self._read_shared_service(owner) if self._service_store is not None else None
        if shared_service is not None and shared_service['retry_at'] > now and not retry:
            return None
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR IGNORE INTO translation_jobs(owner, meeting) VALUES (?,?)', (owner, meeting))
            row = db.execute('SELECT * FROM translation_jobs WHERE owner=? AND meeting=?', (owner, meeting)).fetchone()
            if shared_service is not None:
                service = shared_service
            else:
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
            service = None if self._service_store is not None else db.execute(
                'SELECT * FROM translation_services WHERE owner=?', (owner,)).fetchone()
            service_failed = False
            service_error_code = ''
            any_succeeded = False
            job_generation = job['service_generation']
            for group, translated, error_code, current in results:
                digest = source_fingerprint(group)
                if leased_map.get(group['group_id']) != digest:
                    continue
                attempt = db.execute('SELECT * FROM translation_phrase_attempts WHERE owner=? AND meeting=? AND phrase=?',
                                     (owner, meeting, group['group_id'])).fetchone()
                if error_code in SERVICE_FAILURES:
                    if not service_failed:
                        service_failed = True
                        service_error_code = error_code
                        if self._service_store is None:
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
            if any_succeeded and not service_failed and self._service_store is None:
                # An older in-flight success must not undo a newer failure from another meeting.
                db.execute('UPDATE translation_services SET failures=0, retry_at=0, error_code=? WHERE owner=? AND generation=?',
                           ('', owner, job_generation))
            db.execute('UPDATE translation_jobs SET token=?, lease=0, phrase=?, source_hash=? WHERE owner=? AND meeting=?',
                       ('', '', '', owner, meeting))
            db.commit()
        if self._service_store is not None:
            if service_failed:
                self._record_shared_service_failure(owner, service_error_code)
            elif any_succeeded:
                self._clear_shared_service_if_generation(owner, job_generation)
        if any_succeeded or service_failed or results:
            self.notify(owner, meeting)
            if service_failed and self._service_store is not None:
                self._service_store.notify_owner(owner)

    def finish(self, owner, meeting, token, group, translated, error_code=None, *, current=True):
        self.finish_batch(owner, meeting, token, [(group, translated, error_code, current)])

    def list_glossaries(self) -> list[tuple[str, list[str]]]:
        with self.connect() as db:
            rows = db.execute('SELECT owner, terms_json FROM translation_glossary').fetchall()
        out: list[tuple[str, list[str]]] = []
        for row in rows:
            try:
                parsed = json.loads(row['terms_json'])
            except (TypeError, ValueError):
                parsed = []
            terms = normalize_glossary_terms(parsed if isinstance(parsed, list) else [])
            if terms:
                out.append((str(row['owner']), terms))
        return out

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


def register(
    app,
    subject_of,
    root: Path,
    meeting_api_url: str,
    complete,
    *,
    draft_complete=None,
    draft_batch_complete=None,
    draft_enabled_check=None,
    draft_independent_check=None,
    clean_complete=None,
    clean_draft_complete=None,
    clean_draft_enabled_check=None,
    on_glossary_change=None,
    on_glossary_loaded=None,
    redis_url: str | None = None,
    stream_keepalive_s: float = STREAM_KEEPALIVE_SECONDS,
    stream_max_lifetime_s: float = STREAM_MAX_LIFETIME_SECONDS,
):
    # Outside workspace Git trees; persisted by the existing agent workspace volume.
    store = TranslationStore(root / '.meeting-translations' / 'translations.sqlite3')
    clean_store = TranslationStore(root / '.meeting-translations' / 'clean-vi.sqlite3', service_store=store)

    def _resolve_lang(raw: str | None) -> str:
        lang = (raw or 'en').strip().lower()
        if lang not in {'en', 'vi'}:
            raise HTTPException(422, 'Unsupported translation target language')
        return lang

    def _lane(lang: str):
        if lang == 'vi':
            if clean_complete is None:
                raise HTTPException(404, 'Clean Vietnamese overlay is not configured')
            return (
                clean_store,
                clean_complete,
                clean_draft_complete,
                None,
                clean_draft_enabled_check if clean_draft_enabled_check is not None else draft_enabled_check,
                None,
            )
        return (
            store,
            complete,
            draft_complete,
            draft_batch_complete,
            draft_enabled_check,
            draft_independent_check,
        )

    def is_draft_enabled(lang: str = 'en') -> bool:
        _, _, d_complete, _, d_enabled_check, _ = _lane(lang)
        if d_complete is None:
            return False
        if d_enabled_check is not None:
            try:
                return bool(d_enabled_check())
            except Exception:  # noqa: BLE001
                return False
        return True

    def is_draft_independent(lang: str = 'en') -> bool:
        _, _, _, _, _, d_indep_check = _lane(lang)
        if not is_draft_enabled(lang) or d_indep_check is None:
            return False
        try:
            return bool(d_indep_check())
        except Exception:  # noqa: BLE001
            return False

    def load(request, meeting_id, *, include_context: bool = True, include_partials: bool = False, target_store: TranslationStore | None = None):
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
        (target_store or store).observe(subject, meeting_id, segments)
        live_partials = []
        if live and include_partials:
            canonical_ids = {row['segment_id'] for row in segments}
            try:
                live_doc = meeting_get(meeting_api_url, subject, meeting_id, f'/transcripts/by-id/{meeting_id}')
            except Exception:  # noqa: BLE001 — partial ASR lookup must never block canonical translation
                live_doc = None
            if isinstance(live_doc, dict):
                live_partials = _live_partial_groups(live_doc.get('segments', []), canonical_ids)
        meeting_ctx = None
        if include_context:
            user_terms, _ = store.get_glossary(subject)
            if user_terms and on_glossary_loaded is not None:
                try:
                    on_glossary_loaded(subject, list(user_terms))
                except Exception:  # noqa: BLE001 — fail-open; never block translation
                    pass
            meeting_ctx = extract_meeting_context(meeting, segments, user_glossary=user_terms)
        return subject, segments, live, meeting_ctx, live_partials

    @app.get('/api/translation-glossary')
    def read_glossary(request: Request):
        subject = subject_of(request)
        terms, updated_at = store.get_glossary(subject)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at}

    def _notify_glossary_change(subject: str, terms: list[str]) -> None:
        if on_glossary_change is None:
            return
        try:
            on_glossary_change(subject, list(terms))
        except Exception:  # noqa: BLE001 — fail-open; never break glossary persistence
            pass

    @app.put('/api/translation-glossary')
    def write_glossary(request: Request, body: GlossaryUpdate):
        subject = subject_of(request)
        raw = body.terms if body.terms is not None else (body.text or '')
        terms, updated_at = store.save_glossary(subject, raw)
        store.clear_owner_drafts(subject)
        clean_store.clear_owner_drafts(subject)
        _notify_glossary_change(subject, terms)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at}

    @app.post('/api/translation-glossary/terms')
    def append_glossary_terms(request: Request, body: GlossaryUpdate):
        subject = subject_of(request)
        raw = body.terms if body.terms is not None else (body.text or '')
        terms, updated_at, added = store.add_glossary_terms(subject, raw)
        if added > 0:
            store.clear_owner_drafts(subject)
            clean_store.clear_owner_drafts(subject)
            _notify_glossary_change(subject, terms)
        return {'terms': terms, 'max_terms': MAX_USER_GLOSSARY_TERMS, 'updated_at': updated_at, 'added': added}

    @app.get('/api/meeting-translations/{meeting_id}')
    def read(request: Request, meeting_id: int, lang: str = 'en'):
        target_lang = _resolve_lang(lang)
        lane_store, _, _, _, _, _ = _lane(target_lang)
        draft_on = is_draft_enabled(target_lang)
        draft_indep = is_draft_independent(target_lang)
        subject, segments, live, _, live_partials = load(
            request, meeting_id, include_context=False, include_partials=draft_on, target_store=lane_store,
        )  # Reauthorize without reading glossary on GET poll.
        return lane_store.snapshot(
            subject, meeting_id, segments, live,
            draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
            target_language=target_lang,
        )

    @app.get('/api/meeting-translations/{meeting_id}/stream')
    async def stream(request: Request, meeting_id: int, lang: str = 'en'):
        """SSE push feed combining Redis live transcript pub/sub + TranslationStore updates.

        Authorizes strictly before opening the stream so 401/403/404/422 statuses propagate verbatim.
        GET never invokes inference; clients still POST /api/meeting-translations/{meeting_id} to advance.
        """
        target_lang = _resolve_lang(lang)
        lane_store, _, _, _, _, _ = _lane(target_lang)
        draft_on = is_draft_enabled(target_lang)
        draft_indep = is_draft_independent(target_lang)
        subject, segments, live, _, live_partials = await run_in_threadpool(
            load, request, meeting_id, include_context=False, include_partials=draft_on, target_store=lane_store,
        )
        initial = await run_in_threadpool(
            lambda: lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
        )

        async def _events():
            yield f"data: {json.dumps({'type': 'translation', 'snapshot': initial}, ensure_ascii=False)}\n\n"
            if not live:
                yield f"data: {json.dumps({'type': 'done', 'reason': 'terminal'})}\n\n"
                return

            loop = asyncio.get_running_loop()
            wake = asyncio.Event()
            pending: dict[str, object] = {'transcript': False, 'status': None, 'redis_broken': False}
            lane_store.add_watcher(subject, meeting_id, loop, wake)

            redis_client = None
            pubsub = None
            redis_task: asyncio.Task | None = None
            mutable_ch = f'tc:meeting:{meeting_id}:mutable'
            status_ch = f'bm:meeting:{meeting_id}:status'
            if redis_url:
                try:
                    import redis.asyncio as aioredis
                    redis_client = aioredis.from_url(redis_url, decode_responses=True, socket_connect_timeout=2)
                    pubsub = redis_client.pubsub(ignore_subscribe_messages=True)
                    await pubsub.subscribe(mutable_ch, status_ch)

                    async def _pump_redis():
                        try:
                            async for msg in pubsub.listen():
                                if not isinstance(msg, dict) or msg.get('type') != 'message':
                                    continue
                                ch = msg.get('channel')
                                if ch == mutable_ch:
                                    pending['transcript'] = True
                                    wake.set()
                                elif ch == status_ch:
                                    try:
                                        frame = json.loads(msg.get('data') or '{}')
                                        st = (frame.get('payload') or {}).get('status') if isinstance(frame, dict) else None
                                    except ValueError:
                                        st = None
                                    if isinstance(st, str) and st:
                                        pending['status'] = st
                                    pending['transcript'] = True
                                    wake.set()
                            # Unexpected EOF from pubsub.listen() — force clean client reconnect.
                            pending['redis_broken'] = True
                            wake.set()
                        except asyncio.CancelledError:
                            raise
                        except Exception:  # noqa: BLE001 — close stream so client falls back to poll & reconnects to Redis
                            pending['redis_broken'] = True
                            wake.set()

                    redis_task = asyncio.create_task(_pump_redis())
                except Exception:  # noqa: BLE001 — don't park client on a push-dead stream for 10 minutes
                    if pubsub is not None:
                        try:
                            await pubsub.aclose()
                        except Exception:  # noqa: BLE001
                            pass
                        pubsub = None
                    if redis_client is not None:
                        try:
                            await redis_client.aclose()
                        except Exception:  # noqa: BLE001
                            pass
                        redis_client = None
                    lane_store.remove_watcher(subject, meeting_id, loop, wake)
                    yield f"data: {json.dumps({'type': 'reconnect', 'reason': 'redis_unavailable'})}\n\n"
                    return

            started_at = loop.time()
            last_byte_at = started_at
            last_refresh_at = started_at
            last_snap = initial
            last_digest = _snapshot_digest(initial)
            keepalive_s = max(0.05, float(stream_keepalive_s))
            max_life_s = max(0.1, float(stream_max_lifetime_s))
            wait_step = min(STREAM_POLL_CHECK_SECONDS, keepalive_s, max_life_s)

            try:
                while True:
                    if await request.is_disconnected():
                        break
                    now_mono = loop.time()
                    if now_mono - started_at >= max_life_s:
                        yield f"data: {json.dumps({'type': 'reconnect'})}\n\n"
                        break
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=wait_step)
                    except asyncio.TimeoutError:
                        pass
                    if await request.is_disconnected():
                        break
                    now_mono = loop.time()
                    woke = wake.is_set()
                    if woke:
                        await asyncio.sleep(min(STREAM_DEBOUNCE_SECONDS, max_life_s / 4.0))
                        wake.clear()
                    has_canonical_waiting = any(
                        row.get('status') == 'waiting' and not str(row.get('group_id') or '').startswith(LIVE_PARTIAL_GROUP_PREFIX)
                        for row in (last_snap.get('groups') or [])
                    )
                    tail_check_due = has_canonical_waiting and (now_mono - last_refresh_at) >= 1.0
                    if pending['redis_broken']:
                        yield f"data: {json.dumps({'type': 'reconnect', 'reason': 'redis_disconnected'})}\n\n"
                        break
                    had_transcript = bool(pending['transcript'])
                    pending['transcript'] = False
                    next_status = pending['status']
                    pending['status'] = None

                    if isinstance(next_status, str) and next_status:
                        yield f"data: {json.dumps({'type': 'status', 'status': next_status}, ensure_ascii=False)}\n\n"
                        last_byte_at = loop.time()
                    if had_transcript:
                        yield f"data: {json.dumps({'type': 'transcript'})}\n\n"
                        last_byte_at = loop.time()

                    if woke or tail_check_due:
                        last_refresh_at = loop.time()
                        d_on = is_draft_enabled(target_lang)
                        d_indep = is_draft_independent(target_lang)
                        try:
                            subj_now, segs_now, live_now, _, partials_now = await run_in_threadpool(
                                load, request, meeting_id, include_context=False, include_partials=d_on, target_store=lane_store,
                            )
                            snap_now = await run_in_threadpool(
                                lambda: lane_store.snapshot(
                                    subj_now, meeting_id, segs_now, live_now,
                                    draft_enabled=d_on, live_partials=partials_now, draft_independent=d_indep,
                                    target_language=target_lang,
                                )
                            )
                        except HTTPException as exc:
                            if exc.status_code in (401, 403, 404, 410):
                                break
                            continue
                        except Exception:  # noqa: BLE001
                            continue
                        last_snap = snap_now
                        digest_now = _snapshot_digest(snap_now)
                        if digest_now != last_digest:
                            last_digest = digest_now
                            yield f"data: {json.dumps({'type': 'translation', 'snapshot': snap_now}, ensure_ascii=False)}\n\n"
                            last_byte_at = loop.time()
                        if not live_now:
                            yield f"data: {json.dumps({'type': 'done', 'reason': 'terminal'})}\n\n"
                            break
                    elif loop.time() - last_byte_at >= keepalive_s:
                        yield ': keepalive\n\n'
                        last_byte_at = loop.time()
            finally:
                lane_store.remove_watcher(subject, meeting_id, loop, wake)
                if redis_task is not None:
                    redis_task.cancel()
                    try:
                        await redis_task
                    except (asyncio.CancelledError, Exception):  # noqa: BLE001
                        pass
                if pubsub is not None:
                    try:
                        await pubsub.aclose()
                    except Exception:  # noqa: BLE001
                        pass
                if redis_client is not None:
                    try:
                        await redis_client.aclose()
                    except Exception:  # noqa: BLE001
                        pass

        return StreamingResponse(
            _events(),
            media_type='text/event-stream',
            headers={
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            },
        )

    def _undrafted_waiting_targets(lane_store, subject, meeting_id, state):
        """Return undrafted waiting groups, prioritizing newest live Redis segments ahead of finalized waiting tail."""
        live_rows = []
        tail_rows = []
        for row in state['groups']:
            if row['status'] != 'waiting' or len(row['source_text'].strip()) < MIN_DRAFT_SOURCE_CHARS:
                continue
            digest = source_fingerprint(row)
            if not lane_store.needs_draft(subject, meeting_id, row['group_id'], digest):
                continue
            if row['group_id'].startswith(LIVE_PARTIAL_GROUP_PREFIX):
                live_rows.append(row)
            else:
                tail_rows.append(row)
        targets = list(reversed(live_rows))[:MAX_DRAFTS_PER_ADVANCE]
        if tail_rows and len(targets) < MAX_DRAFTS_PER_ADVANCE:
            targets.append(tail_rows[-1])
        return targets

    def _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, *, allow_multi: bool = False) -> bool:
        lane_store, _, lane_draft_complete, lane_draft_batch_complete, _, _ = _lane(target_lang)
        if not (live and is_draft_enabled(target_lang)) or lane_draft_complete is None:
            return False
        targets = _undrafted_waiting_targets(lane_store, subject, meeting_id, state)
        if not targets:
            return False
        cap = MAX_DRAFTS_PER_ADVANCE if (allow_multi or lane_draft_batch_complete is not None) else 1
        claimed_jobs = []
        for tail in targets[:cap]:
            digest = source_fingerprint(tail)
            if lane_store.claim_draft(subject, meeting_id, tail['group_id'], digest):
                claimed_jobs.append((tail, digest))
        if not claimed_jobs:
            return False

        def _run_one(tail, digest):
            draft_text = None
            try:
                draft_text = lane_draft_complete(
                    request,
                    tail['source_text'],
                    speaker=tail.get('speaker_name') or tail.get('speaker_id') or '',
                    meeting_context=meeting_ctx,
                )
            except Exception:  # noqa: BLE001 — ephemeral draft failures stay silent and never pause durable translation
                draft_text = None
            finally:
                lane_store.finish_draft(
                    subject, meeting_id, tail['group_id'], digest, draft_text,
                    source_text=tail['source_text'],
                )

        if lane_draft_batch_complete is not None and len(claimed_jobs) > 1:
            batch_out = None
            try:
                batch_out = lane_draft_batch_complete(request, [tail['source_text'] for tail, _ in claimed_jobs])
            except Exception:  # noqa: BLE001 — ephemeral draft failures stay silent and never pause durable translation
                batch_out = None
            if isinstance(batch_out, list) and len(batch_out) == len(claimed_jobs):
                for (tail, digest), translated in zip(claimed_jobs, batch_out):
                    lane_store.finish_draft(
                        subject, meeting_id, tail['group_id'], digest,
                        translated if isinstance(translated, str) else None,
                        source_text=tail['source_text'],
                    )
                return True
            # Batch returned None (e.g. 429 cooldown or rare newline mismatch): release older
            # claims so subsequent ticks can translate them individually, and run the newest live turn now.
            for tail, digest in claimed_jobs[1:]:
                lane_store.release_draft(subject, meeting_id, tail['group_id'], digest)
            _run_one(*claimed_jobs[0])
            return True

        for tail, digest in claimed_jobs:
            _run_one(tail, digest)
        return True

    @app.post('/api/meeting-translations/{meeting_id}')
    def advance(request: Request, meeting_id: int, body: Advance, lang: str = 'en'):
        target_lang = _resolve_lang(lang)
        lane_store, lane_complete, _, _, _, _ = _lane(target_lang)
        draft_on = is_draft_enabled(target_lang)
        draft_indep = is_draft_independent(target_lang)
        subject, segments, live, meeting_ctx, live_partials = load(
            request, meeting_id, include_partials=draft_on, target_store=lane_store,
        )
        state = lane_store.snapshot(
            subject, meeting_id, segments, live,
            draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
            target_language=target_lang,
        )
        priority = {sid: index for index, sid in enumerate(body.segment_ids) if len(sid) <= 512}
        pending = [row for row in state['groups'] if row['ready'] and row['status'] != 'complete']
        # Fast-lane: an independent draft provider (Google gtx) serves live Redis ASR & waiting tail
        # concurrently without waiting behind slow durable LLM batches or LLM rate-limit cooldowns.
        if live and draft_on and draft_indep and _undrafted_waiting_targets(lane_store, subject, meeting_id, state):
            if _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, allow_multi=True):
                return lane_store.snapshot(
                    subject, meeting_id, segments, live,
                    draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                    target_language=target_lang,
                )
        if not pending:
            if live and draft_on:
                _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, allow_multi=draft_indep)
                return lane_store.snapshot(
                    subject, meeting_id, segments, live,
                    draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                    target_language=target_lang,
                )
            return state
        # Rendered live turns may be a tail of the archive. Show their translations before backfill.
        has_priority = bool(priority) and any(
            any(member['segment_id'] in priority for member in row['members']) for row in pending
        )
        pending.sort(key=lambda row: min((priority.get(member['segment_id'], len(priority)) for member in row['members']), default=len(priority)))
        if getattr(lane_complete, 'supports_batch', False):
            if has_priority:
                in_view = sum(1 for row in pending if any(member['segment_id'] in priority for member in row['members']))
                batch_limit = min(MAX_BATCH_PHRASES, max(1, in_view))
            else:
                batch_limit = MAX_BATCH_PHRASES
        else:
            batch_limit = 1
        claimed = lane_store.claim_batch(subject, meeting_id, pending, body.retry, limit=batch_limit)
        if not claimed:
            if live and draft_on and draft_indep:
                _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, state, live, meeting_ctx, allow_multi=True)
            return lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
        token, claimed_groups = claimed
        results_by_id = {}
        fallback_done: dict[str, str] = {}
        group_index_by_id = {row['group_id']: idx for idx, row in enumerate(state['groups'])}
        def _context_for(target_group):
            idx = group_index_by_id.get(target_group['group_id'], 0)
            ctx = []
            for prev in state['groups'][max(0, idx - 2):idx]:
                fresh = fallback_done.get(prev['group_id'])
                if fresh is not None:
                    raw_translated = fresh
                elif prev.get('status') == 'complete':
                    raw_translated = prev.get('translated_text')
                else:
                    continue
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
        def _call_complete(text_payload, *, context=None, speaker='', speakers=None, following=None):
            kwargs = {}
            if speakers is not None and getattr(lane_complete, 'supports_batch_speakers', False):
                kwargs['speakers'] = speakers
            if getattr(lane_complete, 'supports_meeting_context', False):
                return lane_complete(
                    request, text_payload, context=context, speaker=speaker,
                    meeting_context=meeting_ctx, following=following, **kwargs,
                )
            if getattr(lane_complete, 'supports_context', False):
                return lane_complete(request, text_payload, context=context, speaker=speaker, **kwargs)
            return lane_complete(request, text_payload)
        can_join_batch = (
            getattr(lane_complete, 'supports_batch', False)
            and len(claimed_groups) > 1
            and all(BATCH_SEPARATOR not in row['source_text'] for row in claimed_groups)
        )
        if can_join_batch:
            joined_source = BATCH_SEPARATOR.join(row['source_text'] for row in claimed_groups)
            group_speakers = [row.get('speaker_name') or row.get('speaker_id') or '' for row in claimed_groups]
            distinct_speakers = {s for s in group_speakers if s}
            batch_speaker = next(iter(distinct_speakers)) if len(distinct_speakers) == 1 else ''
            try:
                candidate = _call_complete(
                    joined_source,
                    context=_context_for(claimed_groups[0]),
                    speaker=batch_speaker,
                    speakers=group_speakers,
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
                    for missing in claimed_groups:
                        results_by_id[missing['group_id']] = (None, code)
                else:
                    can_join_batch = False
                    results_by_id.clear()
        if not can_join_batch:
            for idx, missing in enumerate(claimed_groups):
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
                    fallback_done[missing['group_id']] = translated
                except Exception as exc:  # Provider details, credentials and transcript stay private.
                    error = failure_code(exc)
                results_by_id[missing['group_id']] = (translated, error)
                if error in SERVICE_FAILURES:
                    for remaining in claimed_groups[idx + 1:]:
                        results_by_id[remaining['group_id']] = (None, error)
                    break
        current_by_id = {}
        try:
            # Reauthorize and reread after inference: edits, deletion or regrouping
            # while a model was running must not publish an old response.
            _, segments, live, meeting_ctx, live_partials = load(
                request, meeting_id, include_context=live and draft_on, include_partials=live and draft_on,
                target_store=lane_store,
            )
            latest = lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
            latest_ready = {row['group_id']: source_fingerprint(row) for row in latest['groups'] if row['ready']}
            for missing in claimed_groups:
                if missing['group_id'] in results_by_id:
                    current_by_id[missing['group_id']] = latest_ready.get(missing['group_id']) == source_fingerprint(missing)
        finally:
            batch_outcomes = [
                (missing, *results_by_id[missing['group_id']], current_by_id.get(missing['group_id'], False))
                for missing in claimed_groups if missing['group_id'] in results_by_id
            ]
            lane_store.finish_batch(subject, meeting_id, token, batch_outcomes)
        updated = lane_store.snapshot(
            subject, meeting_id, segments, live,
            draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
            target_language=target_lang,
        )
        if live and draft_on and not any(row['status'] == 'pending' for row in updated['groups']):
            _maybe_draft_waiting_tail(request, target_lang, subject, meeting_id, updated, live, meeting_ctx, allow_multi=draft_indep)
            updated = lane_store.snapshot(
                subject, meeting_id, segments, live,
                draft_enabled=draft_on, live_partials=live_partials, draft_independent=draft_indep,
                target_language=target_lang,
            )
        return updated

    return store
