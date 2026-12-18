"""Bounded question capture; preserve pre-roll and require an anchored ASR wake prefix."""
import io
import wave

import numpy as np

from .assets import verify_vad
from .wakeword import SAMPLE_RATE


class SileroVad:
    def __init__(self, directory, model_path=None):
        import sherpa_onnx as sherpa
        config = sherpa.VadModelConfig()
        config.sample_rate = SAMPLE_RATE
        config.num_threads = 1
        config.silero_vad.model = str(model_path if model_path is not None else verify_vad(directory))
        config.silero_vad.min_silence_duration = .5
        config.silero_vad.min_speech_duration = .15
        config.silero_vad.max_speech_duration = 22
        self.vad = sherpa.VoiceActivityDetector(config, buffer_size_in_seconds=24)
        self.pending = np.array([], dtype=np.float32)
        self.last_end_sample = None

    def reset(self):
        self.vad.reset()
        self.pending = np.array([], dtype=np.float32)
        self.last_end_sample = None

    def feed(self, audio):
        self.pending = np.concatenate([self.pending, audio])
        ended = False
        while len(self.pending) >= 512:
            self.vad.accept_waveform(self.pending[:512])
            self.pending = self.pending[512:]
            while not self.vad.empty():
                segment = self.vad.front
                self.last_end_sample = segment.start + len(segment.samples)
                ended = True
                self.vad.pop()
        return self.vad.is_speech_detected(), ended


class QuestionCapture:
    def __init__(self, event, vad, *, allow_pre_roll_question=True):
        self.vad = vad
        self.allow_pre_roll_question = bool(allow_pre_roll_question)
        # Keep the <=2 s local pre-roll, including the wake and any immediate question.
        # The pinned Python KWS API omits its absolute timestamp offset after silence;
        # do not crop a question using those relative token times. The coordinator
        # accepts only an ASR result beginning with the wake, never arbitrary prefix text.
        self.blocks = [event.pre_roll.copy()]
        self.initial = len(self.blocks[0])
        self.samples = self.initial
        self.finished = False
        self.after_wake = self.initial
        active, ended = self.vad.feed(self.blocks[0])
        if self.allow_pre_roll_question:
            # KWS may report after a short question has already entered the pre-roll.
            # Endpoint that speech after a bounded 1.2 s continuation window so questions
            # spoken entirely inside pre-roll are preserved (clients/speech contract).
            self.started = active or ended
            self.pre_roll_ended = ended and not active
            self.ended_after_start = False
        else:
            # Bot mode: do NOT mark `started = True` merely because the wake phrase itself was
            # active or ended inside pre_roll: a user pausing >=0.5s after "Hey Tina" gets up to 5s.
            self.started = False
            self.pre_roll_ended = False
            self.ended_after_start = False

    def feed(self, audio):
        if self.finished:
            raise ValueError("Capture already finished")
        block = np.asarray(audio, dtype=np.float32)
        if block.ndim != 1 or not 0 < len(block) <= 320 or not np.isfinite(block).all():
            raise ValueError("Invalid question audio block")
        self.samples += len(block)
        if self.samples - self.initial > 20 * SAMPLE_RATE:
            raise ValueError("Question exceeds 20 seconds")
        self.blocks.append(block.copy())
        active, ended = self.vad.feed(block)
        if active and np.sqrt(np.mean(block ** 2)) >= .01 and self.samples > self.after_wake + 1600:
            self.started = True
        if self.allow_pre_roll_question:
            if ended:
                self.pre_roll_ended = True
            if active:
                self.pre_roll_ended = False
            # VAD may have ended only the wake phrase before KWS reports it.
            buffered_end_ready = self.pre_roll_ended and self.samples - self.initial >= 1.2 * SAMPLE_RATE
            if self.started and buffered_end_ready and not active:
                self.finished = True
                return self.wav()
        else:
            if ended and self.started:
                self.ended_after_start = True
            if active:
                self.ended_after_start = False
            if self.started and self.ended_after_start and not active:
                self.finished = True
                return self.wav()
        if not self.started and self.samples - self.initial >= 5 * SAMPLE_RATE:
            raise ValueError("No question after wake phrase")
        return None

    def wav(self):
        output = io.BytesIO()
        pcm = np.rint(np.clip(np.concatenate(self.blocks), -1, 1) * 32767).astype("<i2").tobytes()
        with wave.open(output, "wb") as out:
            out.setnchannels(1); out.setsampwidth(2); out.setframerate(SAMPLE_RATE)
            out.writeframes(pcm)
        return output.getvalue()
