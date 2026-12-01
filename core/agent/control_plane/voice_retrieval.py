"""Local CPU multilingual embeddings; only the caller's approved source list is ranked."""
from collections import OrderedDict
import hashlib
import json
import logging
import os
from pathlib import Path
import threading
import time

MODEL = 'Xenova/multilingual-e5-small'
REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78'
FILES = {
    'onnx/model_quantized.onnx': 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
    'tokenizer.json': '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
}
DIRECTORY = Path(os.environ.get('TINA_VOICE_EMBED_DIR', Path.home() / '.cache/tina/voice-retrieval'))
log = logging.getLogger(__name__)
_lock = threading.Lock()
_LOCK_TIMEOUT = 0.50
_SYNC_INDEX_BUDGET_SEC = 0.35
_SYNC_BATCH_SIZE = 8
_BG_BATCH_SIZE = 4
_BG_MAX_PENDING = 2048
_CACHE_TTL_SEC = 7200.0
_encoder = None
_failed = False
_retry_at = 0.0
_prewarm_started = False
_bg_lock = threading.Lock()
_bg_pending: OrderedDict = OrderedDict()
_bg_running = False
_thread_state = threading.local()


def last_rank_complete() -> bool:
    """True when the most recent semantic_rank on this thread scored every candidate."""
    return bool(getattr(_thread_state, 'last_complete', True))


def file_hash(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def download(directory):
    import tempfile
    import urllib.request
    for relative, expected in FILES.items():
        path = directory / relative
        if path.is_file() and file_hash(path) == expected: continue
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
                temporary = Path(output.name)
                with urllib.request.urlopen(f'https://huggingface.co/{MODEL}/resolve/{REVISION}/{relative}', timeout=120) as response:
                    while block := response.read(1024 * 1024): output.write(block)
            if file_hash(temporary) != expected: raise ValueError('Embedding artifact checksum mismatch')
            temporary.chmod(0o644); temporary.replace(path)
        finally:
            if temporary is not None: temporary.unlink(missing_ok=True)
    print(json.dumps({'model': MODEL, 'revision': REVISION, 'assets_verified': True}), flush=True)


class Encoder:
    def __init__(self, directory):
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer
        for relative, expected in FILES.items():
            if file_hash(directory / relative) != expected: raise ValueError('Embedding artifact checksum mismatch')
        self.np = np
        self.tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
        options = ort.SessionOptions(); options.intra_op_num_threads = 2; options.inter_op_num_threads = 1
        options.log_severity_level = 3
        self.session = ort.InferenceSession(str(directory / 'onnx/model_quantized.onnx'), options,
                                            providers=['CPUExecutionProvider'])
        self.cache = OrderedDict()
        self.last_indexed = 0

    def embed(self, texts, prefix):
        np = self.np
        prefix_ids = self.tokenizer.encode(prefix + ': ', add_special_tokens=False).ids
        capacity = 510 - len(prefix_ids)
        windows, owners = [], []
        for owner, text in enumerate(texts):
            ids = self.tokenizer.encode(text, add_special_tokens=False).ids
            for start in range(0, max(1, len(ids)), capacity - 32):
                windows.append([0] + prefix_ids + ids[start:start + capacity] + [2]); owners.append(owner)
                if start + capacity >= len(ids): break
        vectors = [[] for _ in texts]
        # Sort windows by token length so short transcript lines are not padded to a 512-token neighbor.
        order = sorted(range(len(windows)), key=lambda idx: len(windows[idx]))
        for offset in range(0, len(order), 8):
            batch_indices = order[offset:offset + 8]
            batch = [windows[idx] for idx in batch_indices]
            width = max(map(len, batch))
            inputs = np.full((len(batch), width), 1, dtype=np.int64)
            mask = np.zeros_like(inputs)
            for i, tokens in enumerate(batch): inputs[i, :len(tokens)] = tokens; mask[i, :len(tokens)] = 1
            features = {'input_ids': inputs, 'attention_mask': mask}
            names = {value.name for value in self.session.get_inputs()}
            if 'token_type_ids' in names: features['token_type_ids'] = np.zeros_like(inputs)
            output = self.session.run(None, features)[0]
            weights = mask[..., None]
            pooled = (output * weights).sum(axis=1) / weights.sum(axis=1)
            for i, vector in enumerate(pooled): vectors[owners[batch_indices[i]]].append(vector)
        result = []
        for parts in vectors:
            vector = np.asarray(parts).mean(axis=0).astype(np.float32)
            norm = np.linalg.norm(vector)
            if not np.isfinite(vector).all() or norm <= 0: raise ValueError('Invalid embedding')
            result.append(vector / norm)
        return result

    def rank(self, scope, question, sources, *, priority_indices=None):
        now = time.monotonic()
        for key, (created, _) in list(self.cache.items()):
            if now - created >= _CACHE_TTL_SEC: del self.cache[key]
        query = self.embed([question], 'query')[0]
        deadline = time.monotonic() + _SYNC_INDEX_BUDGET_SEC
        keys = [(scope, s['key'], s['fingerprint']) for s in sources]
        missing_set = {i for i, k in enumerate(keys) if k not in self.cache}
        missing = []
        if priority_indices:
            for idx in priority_indices:
                if type(idx) is int and idx in missing_set:
                    missing.append(idx)
                    missing_set.remove(idx)
        missing.extend(i for i in range(len(keys)) if i in missing_set)
        # Bound synchronous cold indexing on the live voice path; fill the rest asynchronously.
        indexed_missing = 0
        for start in range(0, len(missing), _SYNC_BATCH_SIZE):
            if start > 0 and time.monotonic() >= deadline:
                break
            batch = missing[start:start + _SYNC_BATCH_SIZE]
            for i, vector in zip(batch, self.embed([sources[i]['quote'] for i in batch], 'passage')):
                self.cache[keys[i]] = (now, vector)
                while len(self.cache) > 8192: self.cache.popitem(last=False)
            indexed_missing = start + len(batch)
        if indexed_missing < len(missing):
            remaining = [
                (keys[i], sources[i]['quote'])
                for i in missing[indexed_missing:indexed_missing + _BG_MAX_PENDING]
            ]
            _schedule_background_index(self, remaining)
        ranked = []
        indexed = 0
        for i, key in enumerate(keys):
            cached = self.cache.pop(key, None)
            if cached is None: continue
            _, vector = cached
            self.cache[key] = (now, vector); indexed += 1
            similarity = float(vector @ query)
            if similarity >= .75: ranked.append((i, similarity))
        ranked.sort(key=lambda row: (-row[1], row[0]))
        self.last_indexed = indexed
        log.info('voice retrieval semantic indexed=%d candidates=%d', indexed, len(sources))
        return [i for i, _ in ranked[:16]]


def _schedule_background_index(encoder, items):
    global _bg_running
    if not items:
        return
    with _bg_lock:
        for key, quote in items:
            if key not in _bg_pending:
                _bg_pending[key] = quote
                while len(_bg_pending) > _BG_MAX_PENDING:
                    _bg_pending.popitem(last=False)
        if _bg_running:
            return
        _bg_running = True

    def _drain():
        global _bg_running
        try:
            while True:
                batch = []
                with _bg_lock:
                    while _bg_pending and len(batch) < _BG_BATCH_SIZE:
                        batch.append(_bg_pending.popitem(last=False))
                    if not batch:
                        _bg_running = False
                        return
                if not _lock.acquire(timeout=0.05):
                    with _bg_lock:
                        for key, quote in reversed(batch):
                            _bg_pending[key] = quote
                            _bg_pending.move_to_end(key, last=False)
                    time.sleep(0.05)
                    continue
                try:
                    if _encoder is not encoder:
                        continue
                    todo = [(k, q) for k, q in batch if k not in encoder.cache]
                    if todo:
                        now = time.monotonic()
                        vectors = encoder.embed([q for _, q in todo], 'passage')
                        for (k, _), vec in zip(todo, vectors):
                            encoder.cache[k] = (now, vec)
                            while len(encoder.cache) > 8192:
                                encoder.cache.popitem(last=False)
                except Exception as exc:
                    log.warning('voice semantic background index failed error=%s', type(exc).__name__)
                    with _bg_lock:
                        _bg_pending.clear()
                        _bg_running = False
                    return
                finally:
                    _lock.release()
                time.sleep(0.01)
        except Exception:
            with _bg_lock:
                _bg_running = False

    threading.Thread(target=_drain, name='voice-semantic-index', daemon=True).start()


def prewarm_async(directory=None) -> bool:
    """Warm the local CPU embedding ONNX session on startup so the first voice turn has zero cold-start."""
    global _prewarm_started
    target = Path(directory) if directory is not None else DIRECTORY
    if _encoder is not None:
        return False
    if not all((target / rel).is_file() for rel in FILES):
        return False
    with _bg_lock:
        if _prewarm_started:
            return False
        _prewarm_started = True

    def _load():
        global _encoder, _failed, _retry_at
        if not _lock.acquire(timeout=2.0):
            return
        try:
            if _encoder is None and time.monotonic() >= _retry_at:
                _encoder = Encoder(target)
                _failed, _retry_at = False, 0.0
                log.info('voice semantic retrieval encoder prewarmed')
        except Exception as exc:
            log.warning('voice semantic retrieval prewarm skipped error=%s', type(exc).__name__)
            _failed = True
            _retry_at = time.monotonic() + 30
        finally:
            _lock.release()

    threading.Thread(target=_load, name='voice-semantic-prewarm', daemon=True).start()
    return True


def schedule_index(scope, sources) -> int:
    """Proactively queue uncached meeting/document excerpts for background embedding without blocking."""
    if not sources or _encoder is None:
        return 0
    if not _lock.acquire(timeout=0.01):
        return 0
    try:
        enc = _encoder
        if enc is None:
            return 0
        items = []
        for s in sources:
            quote = s.get('quote')
            if not isinstance(quote, str) or not quote.strip():
                continue
            key = (scope, s['key'], s['fingerprint'])
            if key not in enc.cache:
                items.append((key, quote))
    finally:
        _lock.release()
    if not items:
        return 0
    _schedule_background_index(enc, items[:_BG_MAX_PENDING])
    return min(len(items), _BG_MAX_PENDING)


def semantic_rank(scope, question, sources, *, priority_indices=None):
    global _encoder, _failed, _retry_at
    _thread_state.last_complete = False
    if not sources:
        _thread_state.last_complete = True
        return []
    if not _lock.acquire(timeout=_LOCK_TIMEOUT):
        log.warning('voice semantic retrieval skipped lock_busy=true candidates=%d', len(sources))
        return []
    try:
        if time.monotonic() < _retry_at: return []
        if _encoder is None: _encoder = Encoder(DIRECTORY)
        ranked = (_encoder.rank(scope, question, sources, priority_indices=priority_indices)
                  if priority_indices else _encoder.rank(scope, question, sources))
        _thread_state.last_complete = getattr(_encoder, 'last_indexed', len(sources)) >= len(sources)
        _failed, _retry_at = False, 0.0
        return ranked
    except Exception as exc:
        log.warning('voice semantic retrieval unavailable error=%s', type(exc).__name__)
        _failed = True
        # Retry both initialization and inference faults without hammering unavailable assets/runtime.
        _retry_at = time.monotonic() + 30
        return []
    finally:
        _lock.release()


semantic_rank._accepts_priority = True


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--download', action='store_true', required=True)
    parser.add_argument('--directory', type=Path, default=DIRECTORY)
    download(parser.parse_args().directory)
