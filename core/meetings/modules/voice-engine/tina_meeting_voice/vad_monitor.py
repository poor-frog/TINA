"""Per-channel VAD activity for ASR voice turns; no keyword model or second ASR call."""
import math
from collections import deque
import numpy as np
from .assets import verify_vad
from .capture import SileroVad

# Same floor as gmeet-pipeline/gmeet-capture (-80 dBFS): digital zero and sub-floor comfort noise
# must never trigger a phantom Silero speech onset (Meeting 92 regression).
_MIN_SPEECH_RMS = 1e-4
_AUDIBLE_GRACE_MS = 700


class VadMonitor:
    def __init__(self, directory, emit, clock, factory=None):
        self.directory, self.emit, self.clock = directory, emit, clock
        if factory is None:
            model_path = verify_vad(directory)
            self.factory = lambda: SileroVad(directory, model_path=model_path)
        else:
            self.factory = factory
        self.channels = {}
        self._pool = []
        self.state = 'LISTENING'
        self.last_loud = clock()
        # Check model readiness once before announcing LISTENING.
        self.spare = self.factory()
        emit({'event': 'state', 'state': self.state})

    def _release(self, vad):
        if vad is None or not hasattr(vad, 'reset'):
            return
        vad.reset()
        if len(self._pool) < 32:
            self._pool.append(vad)

    def _acquire(self):
        if self._pool:
            return self._pool.pop()
        vad, self.spare = self.spare, None
        return vad or self.factory()

    def _close_channel(self, channel, row, stamp=None):
        if row.get('active'):
            end_ms = row.get('last_speech')
            event_stamp = stamp if stamp is not None else (end_ms if end_ms is not None else row.get('stamp', 0))
            self.emit({'event': 'activity', 'channel': channel, 'speech': False,
                       'endMs': end_ms, 'stamp': event_stamp})
            row['active'] = False
        self._release(row.get('vad'))

    def _clear_channels(self):
        # control() starts a new generation where consumers already clear their activity map;
        # only release pooled VAD instances here so stale pre-control activity is not re-inserted.
        for row in self.channels.values():
            self._release(row.get('vad'))
        self.channels.clear()

    def tick(self):
        pass  # Rearm requires actual received quiet frames, never a disconnected source.

    def control(self, state):
        if state not in ('THINKING', 'SPEAKING', 'QUIET', 'ERROR'):
            return
        self.state = state
        self._clear_channels()
        self.last_loud = self.clock()
        self.emit({'event': 'state', 'state': state})

    def feed(self, channel, participant, audio, stamp):
        if self.state == 'ERROR':
            return
        samples = np.asarray(audio, dtype=np.float32)
        if (not isinstance(channel, int) or isinstance(channel, bool) or not 0 <= channel < 65536
                or not isinstance(stamp, (int, float)) or not math.isfinite(stamp)
                or samples.ndim != 1 or not 0 < len(samples) <= 16000 or not np.isfinite(samples).all()):
            raise ValueError('Invalid VAD frame')
        now = self.clock()
        rms = float(np.sqrt(np.mean(samples ** 2)))
        if self.state == 'QUIET':
            if rms >= .01:
                self.last_loud = now
            elif now - self.last_loud >= .8:
                self.state = 'LISTENING'
                self.emit({'event': 'state', 'state': self.state})
            # Continue tracking endpoints while wake acceptance stays gated by room quiet.
        for key, row in list(self.channels.items()):
            if now - row['seen'] > 20:
                self._close_channel(key, row)
                del self.channels[key]
        row = self.channels.get(channel)
        if row and (stamp < row['stamp'] or stamp - row['stamp'] > 1000
                    or (participant and row['participant'] and participant != row['participant'])):
            self._close_channel(channel, row)
            del self.channels[channel]
            row = None
        if row is None:
            if len(self.channels) >= 32:
                return
            row = {'vad': self._acquire(), 'active': False, 'last_speech': None, 'last_audible': None,
                   'samples': 0, 'frames': deque(maxlen=2000), 'reported': -math.inf, 'participant': participant}
            self.channels[channel] = row
        # Preserve the last known participant identity when transient glow-less frames send None.
        row['stamp'] = stamp
        row['seen'] = now
        if participant:
            row['participant'] = participant
        frame_end = stamp + len(samples) / 16
        if rms >= _MIN_SPEECH_RMS:
            row['last_audible'] = frame_end
        row['frames'].append((row['samples'], len(samples), stamp))
        row['samples'] += len(samples)
        active, ended = row['vad'].feed(samples)
        if not row['active'] and (active or ended):
            if row['last_audible'] is None or stamp - row['last_audible'] > _AUDIBLE_GRACE_MS:
                return
        boundary = getattr(row['vad'], 'last_end_sample', None)
        if ended and boundary is not None:
            for start, length, capture in row['frames']:
                if start <= boundary <= start + length:
                    row['last_speech'] = capture + (boundary - start) / 16
                    break
        if active:
            row['last_speech'] = frame_end
        if active != row['active'] or ended or (active and now - row['reported'] >= 1):
            row['active'] = active
            row['reported'] = now
            self.emit({'event': 'activity', 'channel': channel, 'speech': active,
                       'endMs': row['last_speech'], 'stamp': frame_end})

    def close(self):
        self.channels.clear()
        self._pool.clear()
        self.spare = None
