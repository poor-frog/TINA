"""One KWS model per bot; channel-local streams, one bounded question per room."""
import base64
import json
import math
import os
import select
import struct
import sys
import time
from pathlib import Path

import numpy as np

from .assets import default_directory, install, install_vad, verify_vad
from .capture import QuestionCapture, SileroVad
from .wakeword import SherpaKws, WakeDetector, BLOCK_SIZE

# Length-prefixed binary audio frame: magic "\x00A" cannot collide with JSON lines (which start with '{').
BINARY_MAGIC = b'\x00A'
BINARY_HEADER = struct.Struct('<2sBBIdQHHI')  # 32 bytes: magic, flags, rsv, channel, stamp, start_sample, plen, rsv2, pcm_bytes
BINARY_FLAG_START_SAMPLE = 0x01
MAX_IPC_FRAME_BYTES = 100000
MAX_BINARY_PARTICIPANT_BYTES = 2048
MAX_BINARY_PCM_BYTES = 64000


class BotVoice:
    def __init__(self, detector_factory, vad_factory, emit, clock=time.monotonic):
        self.detector_factory, self.vad_factory = detector_factory, vad_factory
        self.emit, self.clock = emit, clock
        self.channels = {}
        self.state = 'LISTENING'
        self.capture = None
        self.speaker = None
        self.capture_started = None
        self.last_loud = clock()
        self.closed = False
        self.change('LISTENING')

    def change(self, state):
        self.state = state
        self.emit({'event': 'state', 'state': state})

    def clear(self):
        for row in self.channels.values():
            row['detector'].close()
        self.channels.clear()
        self.capture = None
        self.speaker = None

    def control(self, state):
        if self.closed or state not in ('THINKING', 'SPEAKING', 'QUIET', 'ERROR'):
            return
        self.clear()
        self.last_loud = self.clock()
        self.change(state)

    def tick(self):
        if self.state == 'CAPTURING' and self.capture_started is not None:
            limit = 20 if self.capture.started else 5
            if self.clock() - self.capture_started >= limit:
                self.emit({'event': 'discarded', 'reason': 'question_timeout'})
                self.control('QUIET')

    def feed(self, channel, participant, audio, stamp):
        self.tick()
        if self.closed or self.state in ('THINKING', 'SPEAKING', 'ERROR'):
            return
        if (not isinstance(channel, int) or isinstance(channel, bool) or not 0 <= channel < 65536
                or not isinstance(stamp, (int, float)) or not math.isfinite(stamp)):
            raise ValueError('Invalid capture identity/clock')
        samples = np.asarray(audio, dtype=np.float32)
        if samples.ndim != 1 or not 0 < len(samples) <= 16000 or not np.isfinite(samples).all():
            raise ValueError('Invalid PCM frame')
        now = self.clock()
        loud = float(np.sqrt(np.mean(samples ** 2))) >= .01
        if self.state == 'QUIET':
            if loud:
                self.last_loud = now
            elif now - self.last_loud >= .8:
                self.clear()
                self.change('LISTENING')
            return
        for key, row in list(self.channels.items()):
            if now - row['seen'] > 20 and key != self.speaker:
                row['detector'].close()
                del self.channels[key]
        row = self.channels.get(channel)
        if row and (row['participant'] != participant or stamp < row['stamp'] or stamp - row['stamp'] > 1000):
            row['detector'].close()
            del self.channels[channel]
            row = None
            if self.speaker == channel:
                self.control('QUIET')
                return
        if row is None:
            if len(self.channels) >= 32:
                return
            row = {'detector': self.detector_factory(), 'participant': participant, 'loud': -math.inf}
            self.channels[channel] = row
        row.update(seen=now, stamp=stamp)
        if loud:
            row['loud'] = now
        if self.state == 'CAPTURING' and channel != self.speaker:
            if loud:
                self.emit({'event': 'discarded', 'reason': 'overlapping_channels'})
                self.control('QUIET')
            return
        for offset in range(0, len(samples), BLOCK_SIZE):
            block = samples[offset:offset + BLOCK_SIZE]
            if self.state == 'LISTENING':
                wake = row['detector'].feed(block)
                if wake:
                    if any(key != channel and now - item['loud'] < .25 for key, item in self.channels.items()):
                        self.emit({'event': 'discarded', 'reason': 'ambiguous_wake'})
                        self.control('QUIET')
                        return
                    self.speaker = channel
                    self.capture_started = now
                    self.capture = QuestionCapture(wake, self.vad_factory(), allow_pre_roll_question=False)
                    self.change('CAPTURING')
            elif self.state == 'CAPTURING':
                try:
                    wav = self.capture.feed(block)
                except ValueError:
                    self.emit({'event': 'discarded', 'reason': 'question_timeout'})
                    self.control('QUIET')
                    return
                if wav:
                    self.control('THINKING')
                    self.emit({'event': 'question', 'audio': base64.b64encode(wav).decode('ascii')})
                    return

    def close(self):
        self.clear()
        self.closed = True


class CombinedVoiceMonitor:
    """Single-process VAD + KWS monitor sharing decoded PCM frames without duplicate IPC."""

    def __init__(self, directory, emit, clock=time.monotonic, kws_directory=None, vad_factory=None, kws_factory=None):
        from .vad_monitor import VadMonitor
        from .kws_shadow import KwsMonitor
        self.emit = emit
        self.clock = clock
        self.vad = vad_factory(directory, emit, clock) if vad_factory else VadMonitor(directory, emit, clock)
        self.kws = None
        kws_dir = Path(kws_directory) if kws_directory is not None else Path(directory) / 'livekit-tina-v1'
        try:
            self.kws = kws_factory(kws_dir, emit, clock) if kws_factory else KwsMonitor(kws_dir, emit, clock)
        except Exception:
            emit({'event': 'kws', 'status': 'failed', 'reason': 'init_failed'})

    def tick(self):
        self.vad.tick()
        if self.kws is not None:
            self.kws.tick()

    def control(self, state, target='both'):
        if target not in ('both', 'vad', 'kws'):
            raise ValueError('Invalid control target')
        if target in ('both', 'vad'):
            self.vad.control(state)
        if target in ('both', 'kws') and self.kws is not None:
            self.kws.control(state)

    def feed(self, channel, participant, audio, stamp, start_sample=None):
        self.vad.feed(channel, participant, audio, stamp)
        if self.kws is not None and self.kws.state == 'LISTENING':
            try:
                self.kws.feed(channel, participant, audio, stamp, start_sample=start_sample)
            except Exception:
                self.kws.close()
                self.kws = None
                self.emit({'event': 'kws', 'status': 'failed', 'reason': 'worker_error'})

    def close(self):
        self.vad.close()
        if self.kws is not None:
            self.kws.close()
            self.kws = None


def decode_ipc_frames(pending, on_control, on_audio):
    """Consume complete binary audio frames and JSON-line messages from pending in O(N)."""
    pos = 0
    total = len(pending)
    try:
        while pos < total:
            if pending[pos] == 0:
                if total - pos < BINARY_HEADER.size:
                    break
                magic, flags, reserved, channel, stamp, start_val, plen, reserved2, pcm_bytes = (
                    BINARY_HEADER.unpack_from(pending, pos)
                )
                if magic != BINARY_MAGIC or (flags & ~BINARY_FLAG_START_SAMPLE) or reserved or reserved2:
                    raise ValueError('Invalid binary IPC header')
                if plen > MAX_BINARY_PARTICIPANT_BYTES or pcm_bytes == 0 or pcm_bytes > MAX_BINARY_PCM_BYTES or (pcm_bytes % 4):
                    raise ValueError('Invalid binary IPC frame bounds')
                frame_len = BINARY_HEADER.size + plen + pcm_bytes
                if total - pos < frame_len:
                    break
                p_start = pos + BINARY_HEADER.size
                p_end = p_start + plen
                participant = bytes(pending[p_start:p_end]).decode('utf-8') if plen else None
                if participant is not None and len(participant) > 512:
                    raise ValueError('Invalid participant length')
                pcm = np.frombuffer(bytes(pending[p_end:p_end + pcm_bytes]), dtype='<f4')
                start_sample = start_val if (flags & BINARY_FLAG_START_SAMPLE) else None
                pos += frame_len
                on_audio(channel, participant, pcm, stamp, start_sample)
            else:
                nl = pending.find(b'\n', pos)
                if nl < 0:
                    if total - pos >= MAX_IPC_FRAME_BYTES:
                        raise ValueError('IPC frame exceeds bound')
                    break
                if nl - pos >= MAX_IPC_FRAME_BYTES:
                    raise ValueError('IPC frame exceeds bound')
                line = bytes(pending[pos:nl])
                pos = nl + 1
                if not line:
                    continue
                message = json.loads(line)
                kind = message.get('type')
                if kind == 'control':
                    on_control(message)
                elif kind == 'audio':
                    raw = base64.b64decode(message['audio'], validate=True)
                    on_audio(
                        message['channel'],
                        message.get('participant'),
                        np.frombuffer(raw, dtype='<f4'),
                        message['stamp'],
                        message.get('start_sample'),
                    )
                else:
                    raise ValueError('Unknown IPC message')
    finally:
        if pos:
            del pending[:pos]
    if len(pending) >= MAX_IPC_FRAME_BYTES:
        raise ValueError('IPC frame exceeds bound')


def main():
    directory = Path(sys.argv[1]) if len(sys.argv) > 1 else default_directory()
    if '--setup' in sys.argv:
        if '--vad-only' in sys.argv:
            directory.mkdir(parents=True, exist_ok=True)
            try: verify_vad(directory)
            except ValueError: install_vad(directory)
            # Public model weights are shared read-only with the non-root LiveKit observer.
            verify_vad(directory).chmod(0o644)
            from .turn_assets import install as install_turn_models
            install_turn_models(directory/'turn-models')
        else:
            install(directory)
        return
    generation = 0
    def emit(event):
        event = dict(event, generation=generation)
        print(json.dumps(event, separators=(',', ':')), flush=True)
    combined = '--vad-kws' in sys.argv
    kws_only = '--kws' in sys.argv
    if combined:
        kws_dir = None
        if '--kws-dir' in sys.argv:
            idx = sys.argv.index('--kws-dir')
            if idx + 1 >= len(sys.argv):
                raise ValueError('Missing --kws-dir argument')
            kws_dir = Path(sys.argv[idx + 1])
        engine = CombinedVoiceMonitor(directory, emit, time.monotonic, kws_directory=kws_dir)
    elif kws_only:
        from .kws_shadow import KwsMonitor
        engine = KwsMonitor(directory, emit)
    elif '--vad-only' in sys.argv:
        from .vad_monitor import VadMonitor
        engine = VadMonitor(directory, emit, time.monotonic)
    else:
        loaded = SherpaKws(directory)
        def detector():
            return WakeDetector(SherpaKws(directory, spotter=loaded.spotter))
        vad = SileroVad(directory)
        def fresh_vad():
            vad.vad.reset()
            vad.pending = np.array([], dtype=np.float32)
            return vad
        engine = BotVoice(detector, fresh_vad, emit)

    def handle_control(message):
        nonlocal generation
        generation = message.get('generation', generation)
        if combined:
            engine.control(message.get('state'), target=message.get('target', 'both'))
        else:
            engine.control(message.get('state'))

    def handle_audio(channel, participant, pcm, stamp, start_sample):
        if combined or kws_only:
            engine.feed(channel, participant, pcm, stamp, start_sample=start_sample)
        else:
            engine.feed(channel, participant, pcm, stamp)

    pending = bytearray()
    try:
        while True:
            engine.tick()
            ready, _, _ = select.select([sys.stdin.buffer], [], [], .1)
            if not ready:
                continue
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                break
            pending.extend(chunk)
            decode_ipc_frames(pending, handle_control, handle_audio)
    finally:
        engine.close()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('Meeting voice engine failed', file=sys.stderr)
        sys.exit(1)
