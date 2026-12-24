"""Model-free source-clock and API checks; no downloaded model/code is imported."""
import asyncio
import io
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import httpx
import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from engine import (
    VieGemEngine,
    verify_model_assets,
    name_biased_decoder,
    contextual_biased_decoder,
    merge_micro_gaps,
    split_long_speech_ranges,
    group_speech_spans,
    snap_cut_to_blank,
    load_custom_words,
    configure_cpu_runtime,
)
from asr_audio import AudioInputError
from asr_telemetry import AsrMetrics
from http_worker import create_app


def wav(pcm):
    stream = io.BytesIO()
    sf.write(stream, pcm, 16000, format='WAV', subtype='FLOAT')
    return stream.getvalue()


class EngineTests(unittest.TestCase):
    def test_name_bias_is_opt_in_bounded_and_preserves_baseline_decoder(self):
        base = SimpleNamespace(vocab={'tin', 'anh'}, prefixes={'t', 'ti', 'tin', 'a', 'an', 'anh'},
                               bias_words=set(), bias_weight=0)
        self.assertIs(name_biased_decoder(base, 0), base)
        biased = name_biased_decoder(base, .25)
        self.assertEqual(biased.bias_words, {'tina'})
        self.assertIn('tina', biased.vocab)
        self.assertIn('tina', biased.prefixes)
        self.assertEqual(biased.bias_weight, .25)
        self.assertNotIn('tina', base.vocab)
        self.assertEqual(base.bias_weight, 0)
        for value in (-1, 2.1, float('nan'), float('inf')):
            with self.assertRaises(ValueError): name_biased_decoder(base, value)

    def test_custom_bias_reserves_tina_for_the_name_weight(self):
        class FakeDecoder:
            def __init__(self):
                self.vocab, self.prefixes = {'release'}, {'r', 're', 'rel', 'rele', 'relea', 'releas', 'release'}
                self.bias_words, self.bias_weight = set(), 0

            def _word(self, state, word):
                return state, 2.0

        base = FakeDecoder()
        custom = contextual_biased_decoder(base, ['release', 'TINA'], name_weight=0, custom_weight=1)
        self.assertEqual(custom.bias_words, {'release'})
        self.assertNotIn('tina', custom.vocab)
        self.assertEqual(custom._word(None, 'release')[1], 3.0)
        self.assertEqual(custom._word(None, 'tina')[1], 2.0)

        named = contextual_biased_decoder(base, ['release', 'tina'], name_weight=.25, custom_weight=1)
        self.assertEqual(named.bias_weights, {'release': 1.0, 'tina': .25})
        self.assertEqual(named._word(None, 'tina')[1], 2.25)
        self.assertEqual(base.bias_words, set())

    def test_speech_samples_and_source_offsets(self):
        vad = Mock()
        vad.generate.return_value = [{'value': [[250, 500], [1000, 1500]]}]
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.vad = vad
        engine.decode = Mock(return_value='nội dung')
        pcm = np.linspace(.01, .4, 32000, dtype=np.float32)
        result = engine.transcribe(wav(pcm), 350)
        self.assertEqual([(s['start'], s['end']) for s in result['segments']], [(.25, .5), (1, 1.5)])
        np.testing.assert_array_equal(engine.decode.call_args_list[0].args[0], pcm[4000:8000])
        np.testing.assert_array_equal(engine.decode.call_args_list[1].args[0], pcm[16000:24000])
        cache = vad.generate.call_args.kwargs['cache']
        engine.transcribe(wav(pcm))
        self.assertIsNot(cache, vad.generate.call_args.kwargs['cache'])
        self.assertNotIn('words', result['segments'][0])

    def test_short_input_silence_and_invalid_audio(self):
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.vad = Mock()
        engine.vad.generate.return_value = [{'value': [[0, 200]]}]
        engine.decode = Mock(return_value='có')
        self.assertEqual(engine.transcribe(wav(np.zeros(16000)))['segments'], [])
        engine.vad.generate.assert_not_called()
        result = engine.transcribe(wav(np.full(800, .1)))
        self.assertEqual(result['segments'][0]['end'], .05)
        self.assertEqual(len(engine.decode.call_args.args[0]), 800)
        with self.assertRaises(AudioInputError):
            engine.transcribe(wav(np.array([float('nan')])))

    def test_missing_assets_fail_before_code_import(self):
        with self.assertRaises(FileNotFoundError):
            verify_model_assets(Path('/nonexistent/tina-viegem-model-assets'))

    def test_long_monologue_splits_deterministically_at_quiet_dip(self):
        sr = 16000
        # 20s continuous speech with a quiet 200ms dip at 8.0s (inside [6s, 10s])
        pcm = np.full(20 * sr, 0.25, dtype=np.float32)
        pcm[int(8.0 * sr):int(8.2 * sr)] = 0.002

        # Short (<11s) interval stays untouched
        self.assertEqual(split_long_speech_ranges(pcm[:10 * sr], [(0, 10 * sr)], max_segment_sec=10.0), [(0, 10 * sr)])

        # Growing 12s -> 16s -> 20s speech produces the EXACT same first cut (~8.1s),
        # allowing LocalAgreement-2 to confirm segment 0 incrementally across calls.
        cuts_12 = split_long_speech_ranges(pcm[:12 * sr], [(0, 12 * sr)], max_segment_sec=10.0)
        cuts_16 = split_long_speech_ranges(pcm[:16 * sr], [(0, 16 * sr)], max_segment_sec=10.0)
        cuts_20 = split_long_speech_ranges(pcm, [(0, 20 * sr)], max_segment_sec=10.0)
        self.assertGreaterEqual(len(cuts_12), 2)
        self.assertEqual(cuts_12[0], cuts_16[0])
        self.assertEqual(cuts_16[0], cuts_20[0])
        self.assertTrue(int(7.9 * sr) <= cuts_12[0][1] <= int(8.3 * sr), cuts_12[0])

    def test_default_silence_ms_is_500(self):
        vad = Mock()
        vad.generate.return_value = [{'value': [[0, 1000]]}]
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.vad = vad
        engine.decode = Mock(return_value='xin chào')
        engine.transcribe(wav(np.full(16000, .1, dtype=np.float32)))
        self.assertEqual(vad.generate.call_args.kwargs['max_end_silence_time'], 500)

    def test_encode_segments_spans_nearby_intervals_into_one_forward_pass_and_preserves_timestamps(self):
        sr = 16000
        vad = Mock()
        # Two nearby speech intervals separated by 0.5s (total span 3.5s <= 10s), plus a distant interval 5s later.
        vad.generate.return_value = [{'value': [[0, 1500], [2000, 3500], [8500, 9500]]}]
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.vad = vad
        calls = []

        def fake_probs(seg):
            calls.append(len(seg))
            # 25 frames/sec -> 1 frame per 640 samples, each frame tagged with its index.
            n_frames = max(1, len(seg) // 640)
            return np.arange(n_frames, dtype=np.float32)[:, None]

        engine.probabilities = fake_probs
        pcm = np.full(10 * sr, 0.1, dtype=np.float32)
        encoded = engine.encode_segments(pcm, silence_ms=500)

        # Nearby intervals [0..1.5s] and [2.0..3.5s] merged into ONE 3.5s encoder pass; distant [8.5..9.5s] stays separate.
        self.assertEqual(calls, [int(3.5 * sr), int(1.0 * sr)])
        self.assertEqual([(s, e) for s, e, _ in encoded], [(0, 24000), (32000, 56000), (136000, 152000)])
        # Sliced frames stay disjoint and non-empty on the original interval boundaries,
        # and midpoint partitioning preserves 100% of encoder frames (zero dropped gap frames).
        self.assertGreater(len(encoded[0][2]), 0)
        self.assertGreater(len(encoded[1][2]), 0)
        self.assertLess(encoded[0][2][-1, 0], encoded[1][2][0, 0])
        self.assertEqual(len(encoded[0][2]) + len(encoded[1][2]), int(3.5 * sr) // 640)

    def test_merge_micro_gaps_merges_short_pauses_and_keeps_longer_splits(self):
        sr = 16000
        # 200ms and 350ms dips merge; 500ms pause stays separate for LocalAgreement-2.
        intervals = [
            (0, int(1.0 * sr)),
            (int(1.2 * sr), int(2.0 * sr)),
            (int(2.35 * sr), int(3.0 * sr)),
            (int(3.5 * sr), int(4.5 * sr)),
        ]
        self.assertEqual(
            merge_micro_gaps(intervals, max_gap_sec=0.35),
            [(0, int(3.0 * sr)), (int(3.5 * sr), int(4.5 * sr))],
        )
        self.assertEqual(merge_micro_gaps(intervals, max_gap_sec=0), intervals)

    def test_encode_segments_midpoint_partition_merges_micro_gaps_and_handles_tiny_frame_counts(self):
        sr = 16000
        vad = Mock()
        # 200ms micro-gap merges into [0..2.2s]; 600ms pause separates [2.8..4.0s] in the same span.
        vad.generate.return_value = [{'value': [[0, 1000], [1200, 2200], [2800, 4000]]}]
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.vad = vad
        engine.probabilities = lambda seg: np.arange(max(1, len(seg) // 640), dtype=np.float32)[:, None]
        pcm = np.full(5 * sr, 0.1, dtype=np.float32)
        encoded = engine.encode_segments(pcm, silence_ms=500)
        self.assertEqual([(s, e) for s, e, _ in encoded], [(0, int(2.2 * sr)), (int(2.8 * sr), int(4.0 * sr))])
        # All 100 frames of the 4.0s span are accounted for with zero dropped frames at the 600ms gap.
        all_frames = np.concatenate([p[:, 0] for _, _, p in encoded])
        np.testing.assert_array_equal(all_frames, np.arange(int(4.0 * sr) // 640, dtype=np.float32))

        # Degenerate case where encoder returns fewer frames than intervals in the group must stay non-empty.
        engine.probabilities = lambda _seg: np.zeros((1, 4), dtype=np.float32)
        degenerate = engine.encode_segments(pcm, silence_ms=500)
        self.assertEqual(len(degenerate), 2)
        self.assertTrue(all(len(p) == 1 for _, _, p in degenerate))

    def test_group_speech_spans_respects_span_and_gap_limits(self):
        sr = 16000
        intervals = [(0, 4 * sr), (5 * sr, 9 * sr), (10 * sr, 12 * sr)]
        groups = group_speech_spans(intervals, max_span_sec=10.0, max_gap_sec=2.0)
        self.assertEqual(groups, [[(0, 4 * sr), (5 * sr, 9 * sr)], [(10 * sr, 12 * sr)]])

    def test_group_speech_spans_defaults_to_30s_independent_of_max_segment_sec(self):
        sr = 16000
        # Two contiguous split segments totaling 14s must share ONE encoder pass by default even
        # when TINA_VIEGEM_MAX_SEGMENT_SEC=10, and invalid env strings fall back cleanly.
        intervals = [(0, int(8.4 * sr)), (int(8.4 * sr), 14 * sr)]
        with patch.dict('os.environ', {'TINA_VIEGEM_MAX_SEGMENT_SEC': '10'}, clear=True):
            self.assertEqual(group_speech_spans(intervals), [intervals])
        with patch.dict('os.environ', {'TINA_VIEGEM_MAX_SEGMENT_SEC': 'bad', 'TINA_VIEGEM_MAX_SPAN_SEC': 'nope', 'TINA_VIEGEM_MAX_SPAN_GAP_SEC': 'nan'}, clear=True):
            self.assertEqual(group_speech_spans(intervals), [[iv] for iv in intervals])
        with patch.dict('os.environ', {'TINA_VIEGEM_MAX_SEGMENT_SEC': 'bad', 'TINA_VIEGEM_MAX_SPAN_SEC': 'nope'}, clear=True):
            self.assertEqual(group_speech_spans(intervals), [intervals])
            self.assertEqual(len(split_long_speech_ranges(np.full(14 * sr, 0.2, dtype=np.float32), [(0, 14 * sr)])), 2)

    def test_split_long_speech_ranges_prefers_original_vad_boundaries_over_energy_dip(self):
        sr = 16000
        pcm = np.full(15 * sr, 0.25, dtype=np.float32)
        # Raw energy dip at 8.0s vs original FSMN-VAD boundary at 8.42s (merged by merge_micro_gaps).
        pcm[int(7.92 * sr):int(8.08 * sr)] = 0.001
        vad_cut = int(8.42 * sr)
        cuts_12 = split_long_speech_ranges(pcm[:12 * sr], [(0, 12 * sr)], max_segment_sec=10.0, preferred_cuts=[vad_cut])
        cuts_15 = split_long_speech_ranges(pcm, [(0, 15 * sr)], max_segment_sec=10.0, preferred_cuts=[vad_cut])
        self.assertEqual(cuts_12, [(0, vad_cut), (vad_cut, 12 * sr)])
        self.assertEqual(cuts_15[0], (0, vad_cut))

        # When two VAD boundaries fall inside [6s, 10s], choose the quieter one.
        quiet_cut = int(9.1 * sr)
        pcm[quiet_cut - 1000:quiet_cut + 1000] = 0.0005
        cuts_two = split_long_speech_ranges(pcm, [(0, 15 * sr)], max_segment_sec=10.0, preferred_cuts=[vad_cut, quiet_cut])
        self.assertEqual(cuts_two[0], (0, quiet_cut))

    def test_encode_segments_snaps_contiguous_split_to_ctc_blank_and_aligns_timestamp(self):
        sr = 16000
        vad = Mock()
        # 12s speech split into [0..8.4s] and [8.4..12.0s] by FSMN-VAD (0ms gap, merged then split at 8.4s).
        vad.generate.return_value = [{'value': [[0, 8400], [8400, 12000]]}]
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.vad = vad
        calls = []

        # 25 fps -> 300 frames for 12s; nominal cut at 8.4s = frame 210.
        # Put a speech token spike at frame 210 (blank logprob -5.0) and a clean blank at frame 213 (-0.01).
        def fake_probs(seg):
            calls.append(len(seg))
            n = len(seg) // 640
            probs = np.full((n, 4), -5.0, dtype=np.float32)
            probs[:, 1] = -0.02
            probs[213, 0] = -0.01
            probs[213, 1] = -5.0
            return probs

        engine.probabilities = fake_probs
        pcm = np.full(12 * sr, 0.2, dtype=np.float32)
        with patch.dict('os.environ', {}, clear=True):
            encoded = engine.encode_segments(pcm, silence_ms=500)
        # Encoded in ONE single pass (default max_span_sec=30 > 12s).
        self.assertEqual(calls, [12 * sr])
        self.assertEqual(len(encoded), 2)
        self.assertEqual(len(encoded[0][2]), 213)
        self.assertEqual(len(encoded[1][2]), 300 - 213)
        expected_sample = round(213 * (12 * sr) / 300)
        self.assertEqual(encoded[0][1], expected_sample)
        self.assertEqual(encoded[1][0], expected_sample)

        # Already strongly blank nominal frame stays untouched; single-column arrays stay untouched.
        blank_probs = np.full((10, 4), -5.0, dtype=np.float32)
        blank_probs[5, 0] = -0.02
        blank_probs[7, 0] = -0.001
        self.assertEqual(snap_cut_to_blank(blank_probs, 5, 1, 9), 5)
        self.assertEqual(snap_cut_to_blank(np.arange(10, dtype=np.float32)[:, None], 5, 1, 9), 5)

    def test_custom_words_excludes_vietnamese_collisions_and_dead_punctuated_tokens(self):
        words = set(load_custom_words())
        self.assertIn('kubernetes', words)
        self.assertIn('typescript', words)
        self.assertIn('postgres', words)
        self.assertIn('livekit', words)
        self.assertIn('bedrock', words)
        self.assertNotIn('ai', words)
        self.assertNotIn('ci/cd', words)
        self.assertNotIn('next.js', words)
        self.assertNotIn('end-to-end', words)
        self.assertTrue(all(w.isalnum() for w in words))

    def test_configure_cpu_runtime_enables_bf16_only_when_hardware_supports_it(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            bf16_cpu = Path(tmp) / 'cpu_bf16'
            bf16_cpu.write_text('Features : fp asimd evtstrm bf16 i8mm\n', encoding='utf-8')
            plain_cpu = Path(tmp) / 'cpu_plain'
            plain_cpu.write_text('Features : fp asimd evtstrm\n', encoding='utf-8')
            with patch.dict('os.environ', {'TINA_VIEGEM_DEVICE': 'cpu'}, clear=True):
                configure_cpu_runtime(bf16_cpu)
                self.assertEqual(os.environ.get('DNNL_DEFAULT_FPMATH_MODE'), 'BF16')
                self.assertEqual(os.environ.get('LRU_CACHE_CAPACITY'), '1024')
            with patch.dict('os.environ', {'TINA_VIEGEM_DEVICE': 'cpu'}, clear=True):
                configure_cpu_runtime(plain_cpu)
                self.assertIsNone(os.environ.get('DNNL_DEFAULT_FPMATH_MODE'))
                self.assertEqual(os.environ.get('LRU_CACHE_CAPACITY'), '1024')


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def test_auth_languages_limits_and_model_failure(self):
        fake = Mock()
        fake.transcribe.return_value = {'text': 'xin chào API', 'duration': 1, 'segments': []}
        app = create_app(model_id='5CD-AI/VieGem-ASR', name='VieGem + KenLM', prefix='TINA_VIEGEM',
                         default_directory=Path('.'), load_engine=lambda _: fake,
                         device='cpu', decoder='pytorch-ctc-kenlm', languages=('vi', 'en'))
        app.state.token = 'private-test-token' * 3
        app.state.engine = fake
        app.state.lock = asyncio.Semaphore(1)
        app.state.requests = 0
        app.state.metrics = AsrMetrics()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            headers = {'Authorization': 'Bearer ' + app.state.token}
            audio = wav(np.full(16000, .1))
            async def post(**fields):
                return await client.post('/v1/audio/transcriptions', headers=headers,
                                         files={'file': ('clip.wav', audio)}, data=fields)
            denied = await client.post('/v1/audio/transcriptions', content=b'no multipart parser')
            self.assertEqual(denied.status_code, 401)
            fake.transcribe.assert_not_called()
            for language in ('vi', 'en', 'auto'):
                response = await post(model='5CD-AI/VieGem-ASR', language=language, response_format='verbose_json')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['language'], language if language != 'auto' else 'unknown')
            # P2.1: whitespace-padded language hint must strip consistently on both validation and echo.
            padded = await post(model='5CD-AI/VieGem-ASR', language=' vi ', response_format='verbose_json')
            self.assertEqual(padded.status_code, 200)
            self.assertEqual(padded.json()['language'], 'vi')
            self.assertEqual((await post(model='unknown')).status_code, 400)
            self.assertEqual((await post(language='ja')).status_code, 422)
            with patch.object(app.state, 'max_bytes', 100):
                self.assertEqual((await post()).status_code, 413)
            fake.transcribe.side_effect = AudioInputError('bad audio')
            self.assertEqual((await post()).status_code, 400)
            fake.transcribe.side_effect = RuntimeError('private exception')
            with self.assertLogs('tina.asr', level='ERROR') as captured:
                response = await post()
            self.assertEqual(response.status_code, 502)
            self.assertNotIn('private exception', response.text)
            self.assertTrue(any('error=RuntimeError' in line for line in captured.output))
            self.assertFalse(any('private exception' in line for line in captured.output))
            status = (await client.get('/status')).json()
            self.assertNotIn('xin chào', json.dumps(status, ensure_ascii=False))
            self.assertEqual((await client.get('/capabilities')).json()['languages'], ['vi', 'en'])

    async def test_custom_queue_capacity_is_reported_and_enforced(self):
        fake = Mock()
        fake.transcribe.return_value = {'text': 'ok', 'duration': 1, 'segments': []}
        app = create_app(model_id='5CD-AI/VieGem-ASR', name='VieGem + KenLM', prefix='TINA_VIEGEM',
                         default_directory=Path('.'), load_engine=lambda _: fake,
                         device='cpu', decoder='pytorch-ctc-kenlm', languages=('vi', 'en'), capacity=12)
        app.state.token = 'private-test-token' * 3
        app.state.engine = fake
        app.state.lock = asyncio.Semaphore(1)
        app.state.requests = 12
        app.state.metrics = AsrMetrics()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            status = (await client.get('/status')).json()
            self.assertEqual(status['queue']['capacity'], 12)
            resp = await client.post('/v1/audio/transcriptions',
                                     headers={'Authorization': 'Bearer ' + app.state.token},
                                     files={'file': ('clip.wav', wav(np.full(16000, .1)))})
            self.assertEqual(resp.status_code, 429)

    async def test_split_pipeline_releases_lock_before_kenlm_decode_and_prioritizes_high_requests(self):
        import threading
        decode_lock_states = []
        order = []
        hold_first = threading.Event()
        first_started = threading.Event()

        class FakeSplitEngine:
            def prepare_audio(self, content):
                return np.full(16000, .1, dtype=np.float32), 1.0, True

            def encode_segments(self, pcm, silence_ms=500):
                tag = int(silence_ms)
                order.append(f'encode:{tag}')
                if tag == 501:
                    first_started.set()
                    hold_first.wait(3)
                return [(0, 16000, tag)]

            def decode_segments(self, encoded, duration):
                decode_lock_states.append(app.state.lock.locked())
                return {'text': f'tag-{encoded[0][2]}', 'duration': duration, 'segments': []}

        app = create_app(model_id='5CD-AI/VieGem-ASR', name='VieGem + KenLM', prefix='TINA_VIEGEM',
                         default_directory=Path('.'), load_engine=lambda _: FakeSplitEngine(),
                         device='cpu', decoder='pytorch-ctc-kenlm', languages=('vi', 'en'), capacity=12)
        app.state.token = 'private-test-token' * 3
        app.state.engine = FakeSplitEngine()
        app.state.lock = asyncio.Semaphore(1)
        app.state.requests = 0
        app.state.metrics = AsrMetrics()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            audio = wav(np.full(16000, .1))
            base_h = {'Authorization': 'Bearer ' + app.state.token}
            t1 = asyncio.create_task(client.post('/v1/audio/transcriptions', headers=base_h,
                                                 files={'file': ('a.wav', audio)}, data={'min_silence_duration_ms': '501'}))
            for _ in range(100):
                if first_started.is_set():
                    break
                await asyncio.sleep(.005)
            self.assertTrue(first_started.is_set())
            # Enqueue a normal request first, then a high-priority voice request while t1 holds the lock.
            t_low = asyncio.create_task(client.post('/v1/audio/transcriptions', headers=base_h,
                                                    files={'file': ('b.wav', audio)}, data={'min_silence_duration_ms': '502'}))
            await asyncio.sleep(.03)
            t_high = asyncio.create_task(client.post('/v1/audio/transcriptions',
                                                     headers={**base_h, 'X-ASR-Priority': 'high'},
                                                     files={'file': ('c.wav', audio)}, data={'min_silence_duration_ms': '503'}))
            await asyncio.sleep(.03)
            hold_first.set()
            r1, r_low, r_high = await asyncio.gather(t1, t_low, t_high)
            self.assertEqual([r1.status_code, r_low.status_code, r_high.status_code], [200, 200, 200])
            # High-priority voice request (503) must jump ahead of queued normal request (502).
            self.assertEqual(order, ['encode:501', 'encode:503', 'encode:502'])
            # Lock was released before decode_segments ran for the final request.
            self.assertFalse(decode_lock_states[-1])
            recent = (await client.get('/status')).json()['recent']
            self.assertEqual([row['priority'] for row in recent[:3]].count('high'), 1)
            self.assertEqual([row['priority'] for row in recent[:3]].count('normal'), 2)

    async def test_split_pipeline_skips_kenlm_decode_when_client_disconnects_after_encode(self):
        from starlette.requests import Request
        decode_calls = []
        disconnected = {'flag': False}

        class FakeSplitEngine:
            def prepare_audio(self, content):
                return np.full(16000, .1, dtype=np.float32), 1.0, True

            def encode_segments(self, pcm, silence_ms=500):
                disconnected['flag'] = True
                return [(0, 16000, 'probs')]

            def decode_segments(self, encoded, duration):
                decode_calls.append(encoded)
                return {'text': 'should not run', 'duration': duration, 'segments': []}

        app = create_app(model_id='5CD-AI/VieGem-ASR', name='VieGem + KenLM', prefix='TINA_VIEGEM',
                         default_directory=Path('.'), load_engine=lambda _: FakeSplitEngine(),
                         device='cpu', decoder='pytorch-ctc-kenlm', languages=('vi', 'en'), capacity=4)
        app.state.token = 'private-test-token' * 3
        app.state.engine = FakeSplitEngine()
        app.state.lock = asyncio.Semaphore(1)
        app.state.requests = 0
        app.state.metrics = AsrMetrics()

        async def fake_is_disconnected(self):
            return disconnected['flag']

        with patch.object(Request, 'is_disconnected', fake_is_disconnected):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                resp = await client.post('/v1/audio/transcriptions',
                                         headers={'Authorization': 'Bearer ' + app.state.token},
                                         files={'file': ('a.wav', wav(np.full(16000, .1)))})
        self.assertEqual(resp.status_code, 499)
        self.assertEqual(decode_calls, [])
        self.assertFalse(app.state.lock.locked())
        self.assertEqual(app.state.requests, 0)


class DrainTests(unittest.IsolatedAsyncioTestCase):
    async def test_control_key_and_active_requests_protect_inference(self):
        import threading
        started, release = threading.Event(), threading.Event()
        def transcribe(*_):
            started.set(); release.wait(3)
            return {'text': 'xin chào', 'duration': 1, 'segments': []}
        fake = Mock(); fake.transcribe.side_effect = transcribe
        app = create_app(model_id='test', name='test', prefix='TINA_TEST', default_directory=Path('.'),
                         load_engine=lambda *_: fake, device='cpu', decoder='test', languages=('vi',))
        with patch.dict('os.environ', {'TINA_TEST_TOKEN': 'x' * 32, 'TINA_TEST_DRAIN_KEY': 'y' * 64}):
            async with app.router.lifespan_context(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                denied = await client.post('/internal/drain', headers={'X-ASR-Control-Key': 'x' * 32}, json={'draining': True})
                self.assertEqual(denied.status_code, 401)
                headers = {'X-ASR-Control-Key': 'y' * 64}
                pending = asyncio.create_task(client.post('/v1/audio/transcriptions', headers={'Authorization': 'Bearer ' + 'x' * 32}, files={'file': ('a.wav', b'a')}))
                for _ in range(100):
                    if started.is_set(): break
                    await asyncio.sleep(.005)
                self.assertTrue(started.is_set())
                self.assertEqual((await client.post('/internal/drain', headers=headers, json={'draining': True})).status_code, 409)
                release.set(); self.assertEqual((await pending).status_code, 200)
                self.assertEqual((await client.post('/internal/drain', headers=headers, json=['draining'])).status_code, 422)
                self.assertEqual((await client.post('/internal/drain', headers=headers, json={'draining': True})).status_code, 200)
                blocked = await client.post('/v1/audio/transcriptions', headers={'Authorization': 'Bearer ' + 'x' * 32}, files={'file': ('a.wav', b'a')})
                self.assertEqual(blocked.status_code, 503)
                self.assertEqual((await client.post('/internal/drain', headers=headers, json={'draining': False})).status_code, 200)

    async def test_cancelled_kenlm_decode_remains_shielded_and_blocks_drain_until_thread_exits(self):
        """Gói C P1 #29: cancelling client mid-decode_segments must keep request & http_requests active until thread exits."""
        import threading
        decode_started, decode_release, decode_finished = threading.Event(), threading.Event(), threading.Event()

        class FakeSplitDecodeEngine:
            def prepare_audio(self, content):
                return np.full(16000, .1, dtype=np.float32), 1.0, True
            def encode_segments(self, pcm, silence_ms=500):
                return [(0, 16000, 1)]
            def decode_segments(self, encoded, duration):
                decode_started.set()
                decode_release.wait(3)
                decode_finished.set()
                return {'text': 'decoded', 'duration': duration, 'segments': []}

        app = create_app(model_id='test', name='test', prefix='TINA_TEST', default_directory=Path('.'),
                         load_engine=lambda *_: FakeSplitDecodeEngine(), device='cpu', decoder='test', languages=('vi',))
        with patch.dict('os.environ', {'TINA_TEST_TOKEN': 'x' * 32, 'TINA_TEST_DRAIN_KEY': 'y' * 64}):
            async with app.router.lifespan_context(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                pending = asyncio.create_task(client.post(
                    '/v1/audio/transcriptions',
                    headers={'Authorization': 'Bearer ' + 'x' * 32},
                    files={'file': ('a.wav', wav(np.full(16000, .1)))},
                ))
                for _ in range(200):
                    if decode_started.is_set():
                        break
                    await asyncio.sleep(.005)
                self.assertTrue(decode_started.is_set())
                pending.cancel()
                await asyncio.sleep(.03)
                # While C++ KenLM decode thread is still active, /internal/drain MUST still see http_requests > 0 -> 409!
                drain_busy = await client.post('/internal/drain', headers={'X-ASR-Control-Key': 'y' * 64}, json={'draining': True})
                self.assertEqual(drain_busy.status_code, 409)
                self.assertEqual(app.state.requests, 1)
                decode_release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await pending
                self.assertTrue(decode_finished.is_set())
                self.assertEqual(app.state.requests, 0)
                drain_ok = await client.post('/internal/drain', headers={'X-ASR-Control-Key': 'y' * 64}, json={'draining': True})
                self.assertEqual(drain_ok.status_code, 200)

                # Gói C review P2 #7: negative Content-Length rejected with 400 (not accepted as 0).
                await client.post('/internal/drain', headers={'X-ASR-Control-Key': 'y' * 64}, json={'draining': False})
                neg_cl = await client.post(
                    '/v1/audio/transcriptions',
                    headers={'Authorization': 'Bearer ' + 'x' * 32, 'Content-Length': '-10'},
                    content=b'bad',
                )
                self.assertEqual(neg_cl.status_code, 400)


class WarmupAndPrepareTimingTests(unittest.IsolatedAsyncioTestCase):
    def test_engine_warmup_touches_vad_encoder_and_lm(self):
        engine = VieGemEngine.__new__(VieGemEngine)
        engine.device = 'cpu'
        engine.vad = Mock()
        engine.lm = Mock()
        engine.probabilities = Mock(return_value=np.zeros((4, 8), dtype=np.float32))
        engine.decode_probabilities = Mock(return_value='')
        elapsed = engine.warmup()
        self.assertGreaterEqual(elapsed, 0.0)
        engine.vad.generate.assert_called_once()
        self.assertEqual(len(engine.vad.generate.call_args.kwargs['input']), 16000)
        engine.probabilities.assert_called_once()
        engine.decode_probabilities.assert_called_once()

    async def test_prepare_ms_is_separated_from_queue_ms_and_warmup_endpoint_is_authenticated(self):
        import time

        class SlowPrepareEngine:
            def __init__(self):
                self.warmups = 0

            def prepare_audio(self, content):
                time.sleep(0.06)
                return np.full(16000, .1, dtype=np.float32), 1.0, True

            def encode_segments(self, pcm, silence_ms=500):
                return [(0, 16000, 1)]

            def decode_segments(self, encoded, duration):
                return {'text': 'warm text', 'duration': duration, 'segments': []}

            def warmup(self):
                self.warmups += 1
                return 12.5

        engine = SlowPrepareEngine()
        app = create_app(model_id='5CD-AI/VieGem-ASR', name='VieGem + KenLM', prefix='TINA_VIEGEM',
                         default_directory=Path('.'), load_engine=lambda _: engine,
                         device='cpu', decoder='pytorch-ctc-kenlm', languages=('vi', 'en'), capacity=4)
        with patch.dict('os.environ', {'TINA_VIEGEM_TOKEN': 'z' * 32}):
            async with app.router.lifespan_context(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                headers = {'Authorization': 'Bearer ' + 'z' * 32}
                # /warmup requires bearer auth and does not pollute /status recent request stats.
                self.assertEqual((await client.post('/warmup')).status_code, 401)
                w_resp = await client.post('/warmup', headers=headers)
                self.assertEqual(w_resp.status_code, 200)
                self.assertEqual(w_resp.json()['status'], 'warm')
                self.assertEqual(engine.warmups, 1)
                self.assertEqual((await client.get('/status')).json()['requests']['total'], 0)

                # Slow prepare_audio must land in prepare_ms, NOT queue_ms.
                resp = await client.post(
                    '/v1/audio/transcriptions',
                    headers=headers,
                    files={'file': ('a.wav', wav(np.full(16000, .1)))},
                )
                self.assertEqual(resp.status_code, 200)
                self.assertIn('asr_prepare;dur=', resp.headers.get('server-timing', ''))
                recent = (await client.get('/status')).json()['recent'][0]
                self.assertGreaterEqual(recent['prepare_ms'], 45.0)
                self.assertLess(recent['queue_ms'], 25.0)

                # /warmup rejects with 503 while draining and 429 when full.
                app.state.draining = True
                self.assertEqual((await client.post('/warmup', headers=headers)).status_code, 503)
                app.state.draining = False
                app.state.requests = 4
                self.assertEqual((await client.post('/warmup', headers=headers)).status_code, 429)


class CustomWordsHotReloadTests(unittest.IsolatedAsyncioTestCase):
    def test_filter_glossary_tokens_and_engine_hot_reload(self):
        from engine import filter_glossary_tokens

        filtered = filter_glossary_tokens([
            'OpenTelemetry', 'Arize Phoenix', 'OpenTelemetry App', 'SDK', 'CI/CD', 'Next.js',
            'ai', 'tina', 'Anh Nam', 'Việt Nam', 'Langfuse',
        ])
        self.assertEqual(filtered, ['arize', 'langfuse', 'opentelemetry', 'phoenix', 'sdk'])

        class StubLM:
            def __init__(self):
                self.vocab = {'existing'}
                self.prefixes = {'e'}

            def _word(self, state, word):
                return state, 0.0

        engine = VieGemEngine.__new__(VieGemEngine)
        engine._base_lm = StubLM()
        engine._base_custom_words = ['docker']
        engine._extra_custom_words = []
        engine._extra_custom_words_by_scope = {}
        engine.name_bias = 0.5
        engine.custom_bias_weight = 1.0
        engine.lm = engine._base_lm

        # Scoped updates isolate tenants so tenant B never erases tenant A.
        res_a = engine.set_extra_custom_words(['Langfuse', 'CI/CD', 'tina'], scope='u-alice')
        self.assertEqual(res_a['status'], 'ok')
        self.assertTrue(res_a['applied'])
        self.assertEqual(res_a['extra_count'], 1)
        self.assertEqual(res_a['total_custom_words'], 2)
        res_b = engine.set_extra_custom_words(['OpenTelemetry'], scope='u-bob')
        self.assertEqual(res_b['scope_count'], 2)
        self.assertEqual(res_b['extra_count'], 2)
        self.assertIn('langfuse', engine.lm.bias_weights)
        self.assertIn('opentelemetry', engine.lm.bias_weights)
        self.assertIn('docker', engine.lm.bias_weights)
        self.assertEqual(engine.lm.bias_weights['tina'], 0.5)
        self.assertNotIn('langfuse', engine._base_lm.vocab)

        # When custom_bias_weight == 0, telemetry reports applied=False and 0 effective words.
        engine.custom_bias_weight = 0.0
        res_zero = engine.set_extra_custom_words(['Phoenix'], scope='u-bob')
        self.assertFalse(res_zero['applied'])
        self.assertEqual(res_zero['extra_count'], 0)
        self.assertEqual(res_zero['total_custom_words'], 0)

    async def test_custom_words_endpoint_auth_validation_and_limits(self):
        class ReloadEngine:
            def __init__(self):
                self.received = []

            def set_extra_custom_words(self, words, *, scope='default'):
                self.received.append((scope, list(words)))
                return {'status': 'ok', 'applied': True, 'extra_count': len(words), 'total_custom_words': 10 + len(words), 'custom_weight': 1.0}

        engine = ReloadEngine()
        app = create_app(model_id='5CD-AI/VieGem-ASR', name='VieGem + KenLM', prefix='TINA_VIEGEM',
                         default_directory=Path('.'), load_engine=lambda _: engine,
                         device='cpu', decoder='pytorch-ctc-kenlm', languages=('vi', 'en'), capacity=4)
        with patch.dict('os.environ', {'TINA_VIEGEM_TOKEN': 'y' * 32}):
            async with app.router.lifespan_context(app), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                headers = {'Authorization': 'Bearer ' + 'y' * 32}
                self.assertEqual((await client.post('/custom-words', json={'words': ['langfuse']})).status_code, 401)
                self.assertEqual((await client.post('/custom-words', headers=headers, content=b'not-json')).status_code, 400)
                self.assertEqual((await client.post('/custom-words', headers=headers, json={'words': 'nope'})).status_code, 422)
                self.assertEqual((await client.post('/custom-words', headers=headers, json={'words': ['ok'], 'scope': 'bad/scope'})).status_code, 422)
                self.assertEqual((await client.post('/custom-words', headers=headers, content=b' ' * (65 * 1024))).status_code, 413)

                ok = await client.post('/custom-words', headers=headers, json={'scope': 'u-1234', 'words': ['OpenTelemetry', 'Langfuse']})
                self.assertEqual(ok.status_code, 200)
                self.assertEqual(ok.json()['extra_count'], 2)
                self.assertEqual(engine.received, [('u-1234', ['OpenTelemetry', 'Langfuse'])])
                self.assertEqual((await client.get('/status')).json()['requests']['total'], 0)

                app.state.draining = True
                self.assertEqual((await client.post('/custom-words', headers=headers, json={'words': []})).status_code, 503)
                app.state.draining = False
                app.state.requests = 4
                self.assertEqual((await client.post('/custom-words', headers=headers, json={'words': []})).status_code, 429)


if __name__ == '__main__':
    unittest.main()
