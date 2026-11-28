"""Pinned VieGem CTC + KenLM, with FSMN intervals on the original sample clock."""
import json
import copy
import math
import os
import sys
from pathlib import Path
from types import MethodType

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from asr_assets import fsmn_assets
from asr_audio import RATE, read_audio, speech_ranges, verify_assets

HERE = Path(__file__).resolve().parent
MODEL = '5CD-AI/VieGem-ASR'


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
            words.update(line.split())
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


def split_long_speech_ranges(pcm, intervals, max_segment_sec=None):
    """Deterministically split continuous >max_segment_sec VAD intervals at quietest energy dips.

    The search window [start + 0.6*max, start + max] depends ONLY on `start` (never on `end`),
    so as live audio grows across consecutive ASR calls, the first split point stays identical
    and LocalAgreement-2 can incrementally confirm `draft -> final` without waiting for a long
    silence or hitting the 30-second live buffer ceiling.
    """
    if max_segment_sec is None:
        max_segment_sec = float(os.getenv('TINA_VIEGEM_MAX_SEGMENT_SEC', '10'))
    if not math.isfinite(max_segment_sec) or max_segment_sec <= 0:
        return intervals
    max_samples = int(max_segment_sec * RATE)
    min_samples = max(RATE, int(max_samples * 0.6))
    min_tail = RATE  # require at least 1.0s left after the cut so we never emit tiny stubs
    frame_len = int(0.16 * RATE)  # 160ms energy window
    stride = int(0.04 * RATE)     # 40ms step
    out = []
    for start, end in intervals:
        cur = start
        while end - cur >= max_samples + min_tail:
            win_lo = cur + min_samples
            win_hi = min(cur + max_samples, end - min_tail)
            if win_hi - win_lo < frame_len:
                cut = win_hi
            else:
                best_pos = win_hi - frame_len
                best_energy = float('inf')
                for pos in range(win_lo, win_hi - frame_len + 1, stride):
                    frame = pcm[pos:pos + frame_len]
                    energy = float(np.dot(frame, frame))
                    if energy < best_energy:
                        best_energy = energy
                        best_pos = pos
                cut = best_pos + frame_len // 2
            if cut <= cur or cut >= end:
                break
            out.append((cur, cut))
            cur = cut
        out.append((cur, end))
    return out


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
        lm = LMDecoder(str(directory / 'viegem/lm/viegem_lm.bin'),
                       unigrams=(directory / 'viegem/lm/viegem_lm.unigrams.txt').read_text().split(),
                       alpha=0.35, beta=1.5)
        weight = float(os.getenv('TINA_VIEGEM_NAME_BIAS', '0'))
        custom_weight = float(os.getenv('TINA_VIEGEM_CUSTOM_WEIGHT', '1.0'))
        lm = contextual_biased_decoder(lm, load_custom_words(), weight, custom_weight)
        engine = cls(vad, model, tokenizer, units, lm, device)
        engine.name_bias = weight
        engine.custom_bias_weight = custom_weight
        return engine

    def __init__(self, vad, model, tokenizer, units, lm, device):
        self.vad, self.model, self.tokenizer, self.units, self.lm, self.device = vad, model, tokenizer, units, lm, device
        self.pieces = ['', ''] + tokenizer.convert_ids_to_tokens(units.gemma_ids)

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

    def decode_probabilities(self, probabilities, lm=None):
        return self.units.decode(self.tokenizer, (lm or self.lm).decode(probabilities, self.pieces, beam_width=32))

    def decode(self, pcm):
        return self.decode_probabilities(self.probabilities(pcm))

    def prepare_audio(self, content):
        """Stateless WAV decode & silence check; safe to execute before acquiring the model lock."""
        pcm, duration = read_audio(content)
        return pcm, duration, bool(np.any(pcm))

    def encode_segments(self, pcm, silence_ms=500):
        """Stateful FSMN-VAD + CTC probability forward pass; must be serialized under the model lock."""
        ranges = self.vad.generate(input=np.pad(pcm, (0, max(0, 3200 - len(pcm)))), cache={},
                                   is_final=True, fs=RATE, max_end_silence_time=silence_ms, disable_pbar=True)
        intervals = split_long_speech_ranges(pcm, speech_ranges(ranges, len(pcm)))
        return [(start, end, self.probabilities(pcm[start:end])) for start, end in intervals]

    def decode_segments(self, encoded, duration):
        """Stateless KenLM beam decode; safe to run after releasing the model lock."""
        segments = []
        for start, end, probs in encoded:
            text = self.decode_probabilities(probs).strip()
            if len(text) > 10000:
                raise RuntimeError('ASR output exceeds limit')
            if text:
                segments.append({'start': start / RATE, 'end': min(duration, end / RATE), 'text': text})
        return {'text': ' '.join(s['text'] for s in segments), 'duration': duration, 'segments': segments}

    def transcribe(self, content, silence_ms=500):
        pcm, duration = read_audio(content)
        if not np.any(pcm):
            return {'text': '', 'duration': duration, 'segments': []}
        ranges = self.vad.generate(input=np.pad(pcm, (0, max(0, 3200 - len(pcm)))), cache={},
                                   is_final=True, fs=RATE, max_end_silence_time=silence_ms, disable_pbar=True)
        segments = []
        intervals = split_long_speech_ranges(pcm, speech_ranges(ranges, len(pcm)))
        for start, end in intervals:
            text = self.decode(pcm[start:end]).strip()
            if len(text) > 10000:
                raise RuntimeError('ASR output exceeds limit')
            if text:
                segments.append({'start': start / RATE, 'end': min(duration, end / RATE), 'text': text})
        return {'text': ' '.join(s['text'] for s in segments), 'duration': duration, 'segments': segments}
