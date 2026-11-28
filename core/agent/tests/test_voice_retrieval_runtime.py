"""Semantic failures retain lexical fallback and recover without a process restart."""
import threading

import pytest

from control_plane import voice_retrieval as retrieval


@pytest.mark.parametrize('stage', ['initialization', 'inference'])
def test_semantic_failure_retries_after_cooldown_and_reuses_a_healthy_encoder(monkeypatch, caplog, stage):
    clock, attempts, ranks = [100.0], [], []
    class Encoder:
        def __init__(self, directory):
            attempts.append(directory)
            if stage == 'initialization' and len(attempts) == 1:
                raise OSError('PRIVATE ARTIFACT PATH')

        def rank(self, scope, question, sources):
            ranks.append(scope)
            if stage == 'inference' and len(ranks) == 1:
                raise RuntimeError('PRIVATE SOURCE OR PROVIDER MESSAGE')
            return [0]

    monkeypatch.setattr(retrieval, '_encoder', None)
    monkeypatch.setattr(retrieval, '_failed', False)
    monkeypatch.setattr(retrieval, '_retry_at', 0.0, raising=False)
    monkeypatch.setattr(retrieval, '_lock', threading.Lock())
    monkeypatch.setattr(retrieval, 'Encoder', Encoder)
    monkeypatch.setattr(retrieval.time, 'monotonic', lambda: clock[0])
    rows = [{'key':'a', 'fingerprint':'a', 'quote':'Demo.'}]
    assert retrieval.semantic_rank('scope1', 'demo', rows) == []
    assert retrieval._failed is True
    retry_at = retrieval._retry_at
    assert retry_at > clock[0]
    clock[0] = retry_at - .001
    assert retrieval.semantic_rank('scope2', 'demo', rows) == []
    assert len(attempts) == 1 and len(ranks) == (stage == 'inference')
    clock[0] = retry_at
    assert retrieval.semantic_rank('scope2', 'demo', rows) == [0]
    assert retrieval._failed is False
    attempts_after_recovery = len(attempts)
    assert retrieval.semantic_rank('scope3', 'demo', rows) == [0]
    assert len(attempts) == attempts_after_recovery
    assert 'PRIVATE' not in caplog.text


def test_repeated_semantic_failure_cannot_retry_on_every_request(monkeypatch):
    clock, attempts = [100.0], []
    def unavailable(directory):
        attempts.append(directory)
        raise ValueError('Synthetic checksum mismatch')
    monkeypatch.setattr(retrieval, '_encoder', None)
    monkeypatch.setattr(retrieval, '_failed', False)
    monkeypatch.setattr(retrieval, '_retry_at', 0.0, raising=False)
    monkeypatch.setattr(retrieval, '_lock', threading.Lock())
    monkeypatch.setattr(retrieval, 'Encoder', unavailable)
    monkeypatch.setattr(retrieval.time, 'monotonic', lambda: clock[0])
    rows = [{'key':'a', 'fingerprint':'a', 'quote':'Demo.'}]
    for _ in range(3): assert retrieval.semantic_rank('scope', 'demo', rows) == []
    assert len(attempts) == 1
    clock[0] = retrieval._retry_at
    for _ in range(3): assert retrieval.semantic_rank('scope', 'demo', rows) == []
    assert len(attempts) == 2 and retrieval._retry_at > clock[0]


def test_semantic_rank_logs_warning_when_lock_is_busy(monkeypatch, caplog):
    import logging
    busy_lock = threading.Lock()
    busy_lock.acquire()
    monkeypatch.setattr(retrieval, '_lock', busy_lock)
    monkeypatch.setattr(retrieval, '_LOCK_TIMEOUT', 0.02)
    rows = [{'key': 'a', 'fingerprint': 'a', 'quote': 'Demo.'}]
    try:
        with caplog.at_level(logging.WARNING, logger='control_plane.voice_retrieval'):
            assert retrieval.semantic_rank('scope', 'demo', rows) == []
        assert 'lock_busy=true' in caplog.text
    finally:
        busy_lock.release()


def test_encoder_embed_sorts_batches_by_length_and_preserves_order():
    import numpy as np
    from collections import OrderedDict
    from types import SimpleNamespace

    enc = retrieval.Encoder.__new__(retrieval.Encoder)
    enc.np = np
    enc.cache = OrderedDict()
    enc.last_indexed = 0
    # Fake tokenizer: each word becomes one token id; prefix has 1 id.
    enc.tokenizer = SimpleNamespace(
        encode=lambda text, add_special_tokens=False: SimpleNamespace(
            ids=[len(w) + 10 for w in text.split()] or [10]
        )
    )
    batch_widths = []

    def fake_run(_outputs, features):
        ids = features['input_ids']
        batch_widths.append(ids.shape[1])
        # Deterministic embedding vector encoding the first non-prefix token id so order is verifiable.
        out = np.zeros((ids.shape[0], ids.shape[1], 4), dtype=np.float32)
        for row_idx in range(ids.shape[0]):
            marker = float(ids[row_idx, 2])
            out[row_idx, :, 0] = marker
            out[row_idx, :, 1] = 1.0
        return [out]

    enc.session = SimpleNamespace(
        get_inputs=lambda: [SimpleNamespace(name='input_ids'), SimpleNamespace(name='attention_mask')],
        run=fake_run,
    )
    # 8 short texts + 8 long texts interleaved -> length-sorted batching puts short in batch 1, long in batch 2.
    texts = []
    for i in range(8):
        texts.append(f"s{i}")  # short: 1 token
        texts.append(" ".join([f"longword{i}"] * 20))  # long: 20 tokens
    vectors = enc.embed(texts, 'passage')
    assert len(vectors) == 16
    assert len(batch_widths) == 2
    assert batch_widths[0] < batch_widths[1], f"expected short batch before long batch, got {batch_widths}"
    # Verify order preservation: short items (even indexes) vs long items (odd indexes) keep distinct vectors.
    for i in range(8):
        assert vectors[2 * i][0] != vectors[2 * i + 1][0]


def test_rank_caps_sync_budget_and_fills_remaining_in_background(monkeypatch):
    import numpy as np
    import time
    from collections import OrderedDict

    enc = retrieval.Encoder.__new__(retrieval.Encoder)
    enc.np = np
    enc.cache = OrderedDict()
    enc.last_indexed = 0
    embed_calls = []

    def fake_embed(texts, prefix):
        embed_calls.append((prefix, len(texts)))
        if prefix == 'passage':
            time.sleep(0.08)
        return [np.array([1.0, 0.0], dtype=np.float32) for _ in texts]

    enc.embed = fake_embed
    monkeypatch.setattr(retrieval, '_encoder', enc)
    monkeypatch.setattr(retrieval, '_failed', False)
    monkeypatch.setattr(retrieval, '_retry_at', 0.0)
    monkeypatch.setattr(retrieval, '_lock', threading.Lock())
    monkeypatch.setattr(retrieval, '_SYNC_INDEX_BUDGET_SEC', 0.05)
    monkeypatch.setattr(retrieval, '_bg_pending', OrderedDict())
    monkeypatch.setattr(retrieval, '_bg_running', False)
    rows = [{'key': f'k{i}', 'fingerprint': f'f{i}', 'quote': f'quote {i}'} for i in range(16)]
    ranked = retrieval.semantic_rank('scope-bg', 'query', rows)
    # First mini-batch (4 items) ran synchronously; remaining batches exceeded 0.05s budget and were deferred to background.
    assert len(ranked) == retrieval._SYNC_BATCH_SIZE
    deadline = time.monotonic() + 2.0
    while (len(enc.cache) < 16 or retrieval._bg_running) and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(enc.cache) == 16
    assert retrieval._bg_running is False


def test_prewarm_async_skips_when_assets_missing_and_loads_when_present(tmp_path, monkeypatch):
    import time
    loaded = []

    class FakeEncoder:
        def __init__(self, directory):
            loaded.append(directory)

    monkeypatch.setattr(retrieval, '_encoder', None)
    monkeypatch.setattr(retrieval, '_failed', False)
    monkeypatch.setattr(retrieval, '_retry_at', 0.0)
    monkeypatch.setattr(retrieval, '_lock', threading.Lock())
    monkeypatch.setattr(retrieval, '_prewarm_started', False)
    monkeypatch.setattr(retrieval, 'Encoder', FakeEncoder)

    assert retrieval.prewarm_async(tmp_path) is False
    assert loaded == []

    for rel in retrieval.FILES:
        path = tmp_path / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'stub')
    assert retrieval.prewarm_async(tmp_path) is True
    deadline = time.monotonic() + 2.0
    while retrieval._encoder is None and time.monotonic() < deadline:
        time.sleep(0.01)
    assert loaded == [tmp_path]
    assert isinstance(retrieval._encoder, FakeEncoder)
