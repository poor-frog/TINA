"""Pinned VieGem CTC + KenLM, with FSMN intervals on the original sample clock."""
import copy
import json
import logging
import math
import os
import re
import sys
import time
from pathlib import Path
from types import MethodType

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from asr_assets import fsmn_assets
from asr_audio import RATE, read_audio, speech_ranges, verify_assets

HERE = Path(__file__).resolve().parent
MODEL = '5CD-AI/VieGem-ASR'
_CTC_TOKEN_RE = re.compile(r'[^\W_]+', re.UNICODE)
_ASCII_GLOSSARY_TOKEN_RE = re.compile(r'^[a-z][a-z0-9]{2,31}$')
_VI_SYLLABLE_COLLISIONS = frozenset({
    'anh', 'app', 'ban', 'bao', 'cai', 'can', 'chi', 'cho', 'com', 'con', 'cong', 'cua', 'cung',
    'dan', 'dao', 'dat', 'dau', 'day', 'den', 'deu', 'diem', 'doi', 'don', 'dung', 'duoc',
    'gap', 'gia', 'giao', 'gio', 'hai', 'hang', 'hay', 'het', 'hieu', 'hoa', 'hoat', 'hoc',
    'hon', 'hop', 'ket', 'khi', 'kho', 'khoa', 'khong', 'kieu', 'lam', 'lan', 'len', 'lich',
    'lien', 'loai', 'luc', 'luong', 'mang', 'mau', 'may', 'minh', 'moi', 'mot', 'muc', 'muon',
    'nam', 'nay', 'nen', 'neu', 'nganh', 'ngay', 'nghe', 'nguoi', 'nha', 'nhau', 'nhieu',
    'nhom', 'nhu', 'nhung', 'noi', 'nop', 'nuoc', 'ong', 'phai', 'phan', 'phong', 'phu',
    'qua', 'quan', 'quoc', 'quy', 'rat', 'roi', 'san', 'sang', 'sau', 'sinh', 'song', 'tai',
    'tao', 'tap', 'tat', 'ten', 'tham', 'than', 'thanh', 'thao', 'thay', 'the', 'them', 'theo',
    'thi', 'thich', 'thoi', 'thong', 'thu', 'thuc', 'tien', 'tieu', 'tim', 'tinh', 'toan',
    'toi', 'tot', 'tra', 'trang', 'tren', 'trinh', 'trong', 'trung', 'truoc', 'tuan', 'tuoi',
    'tuy', 'van', 'vao', 'vay', 'viec', 'vien', 'viet', 'vong', 'vua', 'xem', 'xong', 'yeu',
    'tina',
})


def filter_glossary_tokens(raw_terms, *, max_words=256):
    """Extract safe ASCII CTC-compatible technical tokens from user glossary entries.

    Skips punctuated tokens (e.g. 'CI/CD', 'Next.js'), accented Vietnamese words, short 2-letter
    acronyms, 'tina' (controlled solely by TINA_VIEGEM_NAME_BIAS), and common Vietnamese syllables.
    Multi-word entries require sub-tokens of length >= 4 to avoid biasing generic short words.
    """
    if not raw_terms:
        return []
    tokens = []
    seen = set()
    limit = max(0, min(512, int(max_words)))
    for entry in raw_terms:
        if not isinstance(entry, str):
            continue
        pieces = entry.strip().lower().split()
        min_len = 4 if len(pieces) > 1 else 3
        for piece in pieces:
            if len(tokens) >= limit:
                return sorted(tokens)
            if (
                len(piece) >= min_len
                and _ASCII_GLOSSARY_TOKEN_RE.fullmatch(piece)
                and piece not in _VI_SYLLABLE_COLLISIONS
                and piece not in seen
            ):
                seen.add(piece)
                tokens.append(piece)
    return sorted(tokens)


def configure_cpu_runtime(cpuinfo_path=Path('/proc/cpuinfo')):
    """Configure oneDNN/ACL CPU fast-math on Graviton3+ BF16 hardware before PyTorch imports."""
    if os.getenv('TINA_VIEGEM_DEVICE', 'mps') != 'cpu':
        return
    os.environ.setdefault('LRU_CACHE_CAPACITY', '1024')
    if 'DNNL_DEFAULT_FPMATH_MODE' in os.environ:
        return
    try:
        cpuinfo = Path(cpuinfo_path).read_text(encoding='utf-8', errors='ignore').lower()
        if 'bf16' in cpuinfo:
            os.environ['DNNL_DEFAULT_FPMATH_MODE'] = 'BF16'
    except OSError:
        pass


def default_beam_width():
    try:
        return max(4, min(64, int(os.getenv('TINA_VIEGEM_BEAM_WIDTH', '16'))))
    except ValueError:
        return 16


def name_biased_decoder(lm, weight):
    """Opt-in word-level name prior; never mutate the shared baseline decoder."""
    weight = float(weight)
    if not math.isfinite(weight) or not 0 <= weight <= 2:
        raise ValueError('TINA_VIEGEM_NAME_BIAS must be a finite value from 0 to 2')
    if weight == 0:
        return lm
    biased = copy.copy(lm)
    biased.bias_words = {'tina'}
    biased.bias_weight = weight
    # Upstream uses its LM vocabulary to penalize partial/OOV words. Admit the name as well
    # as boosting it; evaluate both effects because this can change competing hypotheses.
    if lm.vocab is not None:
        biased.vocab = lm.vocab | biased.bias_words
        biased.prefixes = lm.prefixes | {word[:i] for word in biased.bias_words for i in range(1, len(word) + 1)}
    return biased


def load_custom_words(file_path=None):
    if file_path is None:
        env_path = os.getenv('TINA_VIEGEM_CUSTOM_WORDS_FILE')
        file_path = Path(env_path) if env_path else HERE / 'custom_words.txt'
    else:
        file_path = Path(file_path)
    if not file_path.is_file():
        return []
    words = set()
    for line in file_path.read_text(encoding='utf-8').splitlines():
        line = line.strip().lower()
        if line and not line.startswith('#'):
            for token in line.split():
                # VieGem CTC normalizes away punctuation; drop dead non-alphanumeric tokens.
                if _CTC_TOKEN_RE.fullmatch(token):
                    words.add(token)
    return sorted(words)


def contextual_biased_decoder(lm, custom_words=None, name_weight=0.0, custom_weight=1.0):
    name_weight, custom_weight = float(name_weight), float(custom_weight)
    if any(not math.isfinite(weight) or not 0 <= weight <= 2 for weight in (name_weight, custom_weight)):
        raise ValueError('VieGem bias weights must be finite values from 0 to 2')

    weights = {
        word.strip().lower(): custom_weight
        for word in custom_words or ()
        if custom_weight and word.strip() and word.strip().lower() != 'tina'
    }
    if name_weight:
        weights['tina'] = name_weight
    if not weights:
        return lm

    biased = copy.copy(lm)
    biased.bias_words = set(weights)
    biased.bias_weight = 0.0
    biased.bias_weights = weights
    if lm.vocab is not None:
        biased.vocab = lm.vocab | biased.bias_words
        biased.prefixes = (lm.prefixes or set()) | {
            word[:i] for word in biased.bias_words for i in range(1, len(word) + 1)
        }

    # Wrap only this copy so per-word weights do not modify the verified model decoder.
    base_word_score = type(lm)._word

    def word_score(self, state, word):
        state, score = base_word_score(self, state, word)
        return state, score + self.bias_weights.get(word, 0.0)

    biased._word = MethodType(word_score, biased)
    return biased


def merge_micro_gaps(intervals, max_gap_sec=None):
    """Merge adjacent FSMN-VAD intervals separated by <=max_gap_sec so short intra-word/clause
    pauses do not fracture CTC decoding into 1-word fragments."""
    if not intervals:
        return []
    if max_gap_sec is None:
        try:
            max_gap_sec = float(os.getenv('TINA_VIEGEM_MERGE_GAP_SEC', '0.35'))
        except ValueError:
            max_gap_sec = 0.35
    if not math.isfinite(max_gap_sec) or max_gap_sec <= 0:
        return list(intervals)
    max_gap_samples = int(max_gap_sec * RATE)
    merged = [intervals[0]]
    for start, end in intervals[1:]:
        prev_start, prev_end = merged[-1]
        if start - prev_end <= max_gap_samples:
            merged[-1] = (prev_start, max(prev_end, end))
        else:
            merged.append((start, end))
    return merged


def _env_float(name, default):
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def split_long_speech_ranges(pcm, intervals, max_segment_sec=None, preferred_cuts=None):
    """Deterministically split continuous >max_segment_sec VAD intervals at natural pauses or quiet dips.

    The search window [start + 0.6*max, start + max] depends ONLY on `start` (never on `end`),
    so as live audio grows across consecutive ASR calls, the first split point stays identical
    and LocalAgreement-2 can incrementally confirm `draft -> final` without waiting for a long
    silence or hitting the 30-second live buffer ceiling.

    When `preferred_cuts` (e.g., original FSMN-VAD inter-segment boundaries that were merged by
    `merge_micro_gaps`) fall inside the search window, the quietest such boundary is preferred
    over scanning raw energy dips so splits stay aligned with real pauses instead of cutting
    mid-word.
    """
    if max_segment_sec is None:
        max_segment_sec = _env_float('TINA_VIEGEM_MAX_SEGMENT_SEC', 10.0)
    if not math.isfinite(max_segment_sec) or max_segment_sec <= 0:
        return intervals
    max_samples = int(max_segment_sec * RATE)
    min_samples = max(RATE, int(max_samples * 0.6))
    min_tail = RATE  # require at least 1.0s left after the cut so we never emit tiny stubs
    frame_len = int(0.16 * RATE)  # 160ms energy window
    half_frame = frame_len // 2
    stride = int(0.04 * RATE)     # 40ms step
    candidates_all = sorted({int(c) for c in (preferred_cuts or ()) if c is not None})
    out = []
    for start, end in intervals:
        cur = start
        while end - cur >= max_samples + min_tail:
            win_lo = cur + min_samples
            win_hi = min(cur + max_samples, end - min_tail)
            if win_hi - win_lo < frame_len:
                cut = win_hi
            else:
                vad_candidates = [c for c in candidates_all if win_lo <= c <= win_hi]
                if vad_candidates:
                    best_cut = vad_candidates[-1]
                    best_energy = float('inf')
                    for c in vad_candidates:
                        lo = max(0, c - half_frame)
                        hi = min(len(pcm), c + half_frame)
                        frame = pcm[lo:hi]
                        energy = float(np.dot(frame, frame)) / max(1, len(frame))
                        if energy < best_energy or (energy == best_energy and c > best_cut):
                            best_energy = energy
                            best_cut = c
                    cut = best_cut
                else:
                    best_pos = win_hi - frame_len
                    best_energy = float('inf')
                    for pos in range(win_lo, win_hi - frame_len + 1, stride):
                        frame = pcm[pos:pos + frame_len]
                        energy = float(np.dot(frame, frame))
                        if energy < best_energy:
                            best_energy = energy
                            best_pos = pos
                    cut = best_pos + half_frame
            if cut <= cur or cut >= end:
                break
            out.append((cur, cut))
            cur = cut
        out.append((cur, end))
    return out


def group_speech_spans(intervals, max_span_sec=None, max_gap_sec=None):
    """Group nearby VAD intervals into bounded spans so Conformer encodes each span in one B=1 pass.

    Defaults `max_span_sec` to 30s (decoupled from `TINA_VIEGEM_MAX_SEGMENT_SEC=10`) so split
    segments inside a single live utterance retain full bidirectional reader context instead of
    being encoded as disconnected passes with degraded accuracy and dropped boundary words.
    """
    if not intervals:
        return []
    if max_span_sec is None:
        max_span_sec = _env_float('TINA_VIEGEM_MAX_SPAN_SEC', 30.0)
    if max_gap_sec is None:
        max_gap_sec = _env_float('TINA_VIEGEM_MAX_SPAN_GAP_SEC', 2.0)
    if not math.isfinite(max_span_sec) or max_span_sec <= 0 or not math.isfinite(max_gap_sec) or max_gap_sec < 0:
        return [[iv] for iv in intervals]
    max_span_samples = int(max_span_sec * RATE)
    max_gap_samples = int(max_gap_sec * RATE)
    groups = [[intervals[0]]]
    for iv in intervals[1:]:
        span_start = groups[-1][0][0]
        prev_end = groups[-1][-1][1]
        if iv[1] - span_start <= max_span_samples and iv[0] - prev_end <= max_gap_samples:
            groups[-1].append(iv)
        else:
            groups.append([iv])
    return groups


def snap_cut_to_blank(probs, nominal_cut, lo, hi, window_frames=6, blank_logprob_threshold=-0.1):
    """Snap a logit-slice boundary to the highest CTC blank-probability frame within `±window_frames`.

    Token 0 is CTC blank (`CTCModel`). When `nominal_cut` is already strongly blank (or `probs` is
    a single-column synthetic array), return `nominal_cut` unchanged.
    """
    cut = max(lo, min(hi, int(nominal_cut)))
    if getattr(probs, 'ndim', 0) != 2 or probs.shape[1] <= 1:
        return cut
    n_frames = probs.shape[0]
    if n_frames <= 0 or cut >= n_frames:
        return cut
    cur_lp = float(probs[cut, 0])
    if math.isfinite(cur_lp) and cur_lp >= blank_logprob_threshold:
        return cut
    search_lo = max(lo, cut - window_frames)
    search_hi = min(hi, n_frames - 1, cut + window_frames)
    if search_lo > search_hi:
        return cut
    best_f = cut
    best_lp = cur_lp if math.isfinite(cur_lp) else -float('inf')
    for f in range(search_lo, search_hi + 1):
        lp = float(probs[f, 0])
        if not math.isfinite(lp):
            continue
        if lp > best_lp or (lp == best_lp and abs(f - cut) < abs(best_f - cut)):
            best_lp = lp
            best_f = f
    return best_f


def _effective_cpu_count():
    """Respect Linux cgroup v2/v1 CPU quotas on Fargate/Docker so PyTorch avoids CFS thread thrashing."""
    try:
        cpu_max = Path('/sys/fs/cgroup/cpu.max')
        if cpu_max.is_file():
            parts = cpu_max.read_text().strip().split()
            if len(parts) == 2 and parts[0] != 'max':
                quota, period = int(parts[0]), int(parts[1])
                if quota > 0 and period > 0:
                    return max(1, math.ceil(quota / period))
        quota_file = Path('/sys/fs/cgroup/cpu/cpu.cfs_quota_us')
        period_file = Path('/sys/fs/cgroup/cpu/cpu.cfs_period_us')
        if quota_file.is_file() and period_file.is_file():
            quota, period = int(quota_file.read_text().strip()), int(period_file.read_text().strip())
            if quota > 0 and period > 0:
                return max(1, math.ceil(quota / period))
    except (OSError, ValueError):
        pass
    return os.cpu_count() or 2


def verify_model_assets(directory):
    manifest = json.loads((HERE / 'model-assets.json').read_text())
    for group, spec in manifest.items():
        verify_assets(directory / group, spec['files'])
    verify_assets(directory / 'fsmn-vad', fsmn_assets()['files'])


class VieGemEngine:
    @classmethod
    def load(cls, directory):
        configure_cpu_runtime()
        import torch
        from funasr import AutoModel
        from transformers import AutoTokenizer

        directory = Path(directory).resolve()
        verify_model_assets(directory)  # Verify code before importing it; all loading stays local.
        device = os.getenv('TINA_VIEGEM_DEVICE', 'mps')
        if device not in ('cpu', 'mps', 'cuda'):
            raise ValueError('TINA_VIEGEM_DEVICE must be cpu, mps or cuda')
        if device == 'mps' and not torch.backends.mps.is_available():
            raise RuntimeError('VieGem MPS requires an available Apple Metal device')
        if device == 'cuda' and not torch.cuda.is_available():
            raise RuntimeError('VieGem CUDA requires an available NVIDIA device')
        cpus = _effective_cpu_count()
        default_threads = min(6, cpus if cpus <= 4 else max(2, cpus // 2))
        try:
            threads = max(1, min(16, int(os.getenv('TINA_VIEGEM_THREADS', str(default_threads)))))
        except ValueError:
            threads = default_threads
        torch.set_num_threads(threads)
        sys.path.insert(0, str(directory / 'viegem'))
        from asr.model import CTCModel, ModelConfig
        from asr.text import Units
        from asr.lm_decode import LMDecoder

        checkpoint = torch.load(directory / 'viegem/viegem_asr.pt', map_location='cpu', weights_only=True)
        cfg = ModelConfig.from_dict(checkpoint['model_config'])
        if cfg.encoder_id != 'google/embeddinggemma-2':
            raise ValueError('Unexpected VieGem base model')
        cfg.encoder_id = str(directory / 'base')
        units = Units(checkpoint['gemma_ids'])
        tokenizer = AutoTokenizer.from_pretrained(cfg.encoder_id, local_files_only=True, trust_remote_code=False)
        model = CTCModel(cfg, units.gemma_ids)
        expected = set(model.trainable_state_dict())
        loaded = model.load_state_dict(checkpoint['model'], strict=False)
        if loaded.unexpected_keys or expected.intersection(loaded.missing_keys):
            raise ValueError('VieGem checkpoint does not cover the trained model parameters')
        del checkpoint
        model = model.float().eval().to(device)
        vad = AutoModel(model=str(directory / 'fsmn-vad'), device='cpu', disable_update=True,
                        disable_pbar=True, disable_log=True)
        base_lm = LMDecoder(str(directory / 'viegem/lm/viegem_lm.bin'),
                            unigrams=(directory / 'viegem/lm/viegem_lm.unigrams.txt').read_text().split(),
                            alpha=0.35, beta=1.5)
        weight = _env_float('TINA_VIEGEM_NAME_BIAS', 0.0)
        custom_weight = _env_float('TINA_VIEGEM_CUSTOM_WEIGHT', 1.5)
        base_custom_words = load_custom_words()
        lm = contextual_biased_decoder(base_lm, base_custom_words, weight, custom_weight)
        engine = cls(vad, model, tokenizer, units, lm, device)
        engine._base_lm = base_lm
        engine._base_custom_words = list(base_custom_words)
        engine._extra_custom_words = []
        engine._extra_custom_words_by_scope = {}
        engine.name_bias = weight
        engine.custom_bias_weight = custom_weight
        if os.getenv('TINA_VIEGEM_WARMUP', '1').strip().lower() not in ('0', 'false', 'no', 'off'):
            try:
                warmup_ms = engine.warmup()
                logging.getLogger('tina.asr').info(
                    json.dumps({'event': 'asr_startup_warmup', 'device': device, 'warmup_ms': round(warmup_ms, 3)})
                )
            except Exception as exc:
                logging.getLogger('tina.asr').warning('VieGem startup warmup failed error=%s', type(exc).__name__)
        return engine

    def __init__(self, vad, model, tokenizer, units, lm, device, beam_width=None):
        self.vad, self.model, self.tokenizer, self.units, self.lm, self.device = vad, model, tokenizer, units, lm, device
        self._base_lm = lm
        self._base_custom_words = []
        self._extra_custom_words = []
        self._extra_custom_words_by_scope = {}
        self.name_bias = 0.0
        self.custom_bias_weight = 1.0
        self.pieces = ['', ''] + tokenizer.convert_ids_to_tokens(units.gemma_ids)
        self.beam_width = default_beam_width() if beam_width is None else max(4, min(64, int(beam_width)))

    def set_extra_custom_words(self, raw_terms, *, scope='default'):
        """Hot-reload dynamic glossary words into the KenLM biasing wrapper without restarting.

        Scoped by caller/owner key so updates from one tenant never erase another tenant's terms.
        """
        base_lm = getattr(self, '_base_lm', None) or getattr(self, 'lm', None)
        if base_lm is None:
            return {'status': 'unsupported'}
        scope_key = str(scope or 'default').strip()[:64] or 'default'
        extra = filter_glossary_tokens(raw_terms, max_words=256)
        by_scope = getattr(self, '_extra_custom_words_by_scope', None)
        if not isinstance(by_scope, dict):
            by_scope = {}
            self._extra_custom_words_by_scope = by_scope
        if extra:
            if scope_key not in by_scope and len(by_scope) >= 64:
                by_scope.pop(next(iter(by_scope)))
            by_scope[scope_key] = extra
        else:
            by_scope.pop(scope_key, None)
        union_extra = sorted({w for words in by_scope.values() for w in words})[:512]
        base_words = list(getattr(self, '_base_custom_words', ()))
        merged = sorted(set(base_words) | set(union_extra))
        name_bias = float(getattr(self, 'name_bias', 0.0))
        custom_weight = float(getattr(self, 'custom_bias_weight', 1.0))
        self.lm = contextual_biased_decoder(base_lm, merged, name_bias, custom_weight)
        self._extra_custom_words = union_extra
        applied = custom_weight > 0.0
        return {
            'status': 'ok',
            'applied': applied,
            'scope_count': len(by_scope),
            'extra_count': len(union_extra) if applied else 0,
            'total_custom_words': len(merged) if applied else 0,
            'custom_weight': custom_weight,
        }

    def warmup(self):
        """Run a 1s dummy pass through FSMN-VAD, CTC encoder, and KenLM to warm MPS kernels & pages."""
        started = time.perf_counter()
        dummy = np.zeros(RATE, dtype=np.float32)
        if getattr(self, 'vad', None) is not None:
            self.vad.generate(input=dummy, cache={}, is_final=True, fs=RATE, max_end_silence_time=500, disable_pbar=True)
        probs = self.probabilities(dummy)
        if getattr(self, 'lm', None) is not None and len(probs) > 0:
            self.decode_probabilities(probs[:min(2, len(probs))])
        if self.device == 'mps':
            import torch
            if torch.backends.mps.is_available():
                torch.mps.synchronize()
        return (time.perf_counter() - started) * 1000

    def probabilities(self, pcm):
        import torch

        # Upstream feature extraction needs a complete analysis frame; padding is inference-only.
        minimum = self.model.mel.frame_length + 1
        x = torch.from_numpy(np.pad(pcm, (0, max(0, minimum - len(pcm))))[None]).to(self.device)
        with torch.inference_mode():
            logits, lengths = self.model(x, torch.tensor([x.shape[1]], device=self.device), streaming=False)
            probabilities = torch.log_softmax(logits[0, :int(lengths[0])].float(), -1).cpu().numpy()
        if not len(probabilities) or not np.isfinite(probabilities).all():
            raise RuntimeError('VieGem returned invalid CTC probabilities')
        return probabilities

    def decode_probabilities(self, probabilities, lm=None, beam_width=None):
        width = getattr(self, 'beam_width', 16) if beam_width is None else int(beam_width)
        return self.units.decode(self.tokenizer, (lm or self.lm).decode(probabilities, self.pieces, beam_width=width))

    def decode(self, pcm):
        return self.decode_probabilities(self.probabilities(pcm))

    def prepare_audio(self, content):
        """Stateless WAV decode & silence check; safe to execute before acquiring the model lock."""
        pcm, duration = read_audio(content)
        return pcm, duration, bool(np.any(pcm))

    def encode_segments(self, pcm, silence_ms=500):
        """Stateful FSMN-VAD + single-pass spanned CTC forward pass; must be serialized under the model lock."""
        ranges = self.vad.generate(input=np.pad(pcm, (0, max(0, 3200 - len(pcm)))), cache={},
                                   is_final=True, fs=RATE, max_end_silence_time=silence_ms, disable_pbar=True)
        raw_intervals = speech_ranges(ranges, len(pcm))
        preferred_cuts = [
            (raw_intervals[i][1] + raw_intervals[i + 1][0]) // 2
            for i in range(len(raw_intervals) - 1)
        ]
        intervals = split_long_speech_ranges(pcm, merge_micro_gaps(raw_intervals), preferred_cuts=preferred_cuts)
        encoded = []
        for group in group_speech_spans(intervals):
            if len(group) == 1:
                start, end = group[0]
                encoded.append((start, end, self.probabilities(pcm[start:end])))
                continue
            span_start, span_end = group[0][0], group[-1][1]
            span_len = max(1, span_end - span_start)
            probs = self.probabilities(pcm[span_start:span_end])
            n_frames = len(probs)
            # Partition the entire Conformer frame sequence at midpoints of inter-interval silence
            # gaps (snapped to the strongest nearby CTC blank frame so spikes are never split
            # mid-word) rather than tight [start, end] slicing.
            if n_frames < len(group):
                for start, end in group:
                    f0 = max(0, min(n_frames - 1, math.floor((start - span_start) * n_frames / span_len)))
                    f1 = max(f0 + 1, min(n_frames, math.ceil((end - span_start) * n_frames / span_len)))
                    encoded.append((start, end, probs[f0:f1]))
                continue
            bounds = [[start, end] for start, end in group]
            cuts = [0]
            for i in range(len(group) - 1):
                mid_sample = (group[i][1] + group[i + 1][0]) // 2
                nominal = round((mid_sample - span_start) * n_frames / span_len)
                min_cut = cuts[-1] + 1
                max_cut = n_frames - (len(group) - 1 - i)
                cut = snap_cut_to_blank(probs, nominal, min_cut, max_cut)
                cuts.append(cut)
                # Keep contiguous split timestamps aligned with the snapped CTC blank boundary so
                # live LocalAgreement buffer trimming matches the decoded segment exactly.
                if group[i][1] == group[i + 1][0] and cut != nominal:
                    snapped_sample = span_start + round(cut * span_len / n_frames)
                    snapped_sample = max(bounds[i][0] + 1, min(bounds[i + 1][1] - 1, snapped_sample))
                    bounds[i][1] = snapped_sample
                    bounds[i + 1][0] = snapped_sample
            cuts.append(n_frames)
            for idx, (start, end) in enumerate(bounds):
                encoded.append((start, end, probs[cuts[idx]:cuts[idx + 1]]))
        return encoded

    def decode_segments(self, encoded, duration):
        """Stateless KenLM beam decode; safe to run after releasing the model lock."""
        lm = self.lm
        segments = []
        for start, end, probs in encoded:
            text = self.decode_probabilities(probs, lm=lm).strip()
            if len(text) > 10000:
                raise RuntimeError('ASR output exceeds limit')
            if text:
                segments.append({'start': start / RATE, 'end': min(duration, end / RATE), 'text': text})
        return {'text': ' '.join(s['text'] for s in segments), 'duration': duration, 'segments': segments}

    def transcribe(self, content, silence_ms=500):
        pcm, duration = read_audio(content)
        if not np.any(pcm):
            return {'text': '', 'duration': duration, 'segments': []}
        # When running on a real loaded model (not a unit-test double mocking `decode`), share the
        # exact same single-pass `encode_segments` + `decode_segments` path used by http_worker.py.
        if getattr(self, 'model', None) is not None:
            return self.decode_segments(self.encode_segments(pcm, silence_ms=silence_ms), duration)
        ranges = self.vad.generate(input=np.pad(pcm, (0, max(0, 3200 - len(pcm)))), cache={},
                                   is_final=True, fs=RATE, max_end_silence_time=silence_ms, disable_pbar=True)
        segments = []
        raw_intervals = speech_ranges(ranges, len(pcm))
        preferred_cuts = [
            (raw_intervals[i][1] + raw_intervals[i + 1][0]) // 2
            for i in range(len(raw_intervals) - 1)
        ]
        intervals = split_long_speech_ranges(pcm, merge_micro_gaps(raw_intervals), preferred_cuts=preferred_cuts)
        for start, end in intervals:
            text = self.decode(pcm[start:end]).strip()
            if len(text) > 10000:
                raise RuntimeError('ASR output exceeds limit')
            if text:
                segments.append({'start': start / RATE, 'end': min(duration, end / RATE), 'text': text})
        return {'text': ' '.join(s['text'] for s in segments), 'duration': duration, 'segments': segments}
