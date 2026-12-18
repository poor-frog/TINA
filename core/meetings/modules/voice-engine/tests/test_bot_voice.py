"""Room arbitration/quiet gate without microphone or native inference."""
import base64
import json
import struct
from pathlib import Path
import numpy as np
import pytest
from tina_meeting_voice.bot import (
    BINARY_FLAG_START_SAMPLE,
    BINARY_HEADER,
    BINARY_MAGIC,
    BotVoice,
    CombinedVoiceMonitor,
    decode_ipc_frames,
)
from tina_meeting_voice.wakeword import WakeDetector


class Kws:
    def __init__(self): self.trigger = False
    def accept(self, audio): return self.trigger
    def reset(self): self.trigger = False


class Vad:
    def feed(self, audio): return True, False


def fixture():
    now = [0.0]
    detectors, events = [], []
    def detector():
        value = WakeDetector(Kws()); detectors.append(value); return value
    engine = BotVoice(detector, Vad, events.append, lambda: now[0])
    return engine, now, detectors, events


def test_channel_streams_are_independent_and_identity_changes_reset():
    engine, now, detectors, events = fixture()
    engine.feed(1, 'a', np.ones(320), 1000)
    engine.feed(2, 'b', np.ones(320), 1000)
    assert len(detectors) == 2 and detectors[0] is not detectors[1]
    engine.feed(1, 'c', np.zeros(320), 1020)
    assert detectors[0].closed and len(detectors) == 3
    engine.close()
    assert all(d.closed for d in detectors)


def test_overlapping_wake_does_not_pick_an_arbitrary_speaker():
    engine, now, detectors, events = fixture()
    engine.feed(1, 'a', np.ones(320), 1000)
    engine.feed(2, 'b', np.ones(320), 1000)
    detectors[0].kws.trigger = True
    engine.feed(1, 'a', np.ones(320), 1020)
    assert engine.state == 'QUIET'
    assert any(e.get('reason') == 'ambiguous_wake' for e in events)
    assert not any(e['event'] == 'question' for e in events)


def test_overlap_during_capture_discards_question():
    engine, now, detectors, events = fixture()
    engine.feed(1, 'a', np.ones(320), 1000)
    detectors[0].kws.trigger = True
    engine.feed(1, 'a', np.ones(320), 1020)
    assert engine.state == 'CAPTURING'
    engine.feed(2, 'b', np.ones(320), 1020)
    assert engine.state == 'QUIET'
    assert engine.capture is None


def test_quiet_wait_uses_room_time_not_sum_of_silent_channels():
    engine, now, detectors, events = fixture()
    engine.control('SPEAKING')
    engine.feed(1, 'a', np.ones(320), 1000)
    assert engine.state == 'SPEAKING' and not detectors
    engine.control('QUIET')
    for channel in range(32): engine.feed(channel, str(channel), np.zeros(320), 1000)
    assert engine.state == 'QUIET'
    now[0] = .79
    engine.feed(0, '0', np.zeros(320), 1020)
    assert engine.state == 'QUIET'
    now[0] = .81
    engine.feed(0, '0', np.zeros(320), 1040)
    assert engine.state == 'LISTENING'


def test_missing_source_audio_still_expires_capture_on_wall_clock():
    engine, now, detectors, events = fixture()
    engine.feed(1, 'a', np.ones(320), 1000)
    detectors[0].kws.trigger = True
    engine.feed(1, 'a', np.ones(320), 1020)
    assert engine.state == 'CAPTURING'
    now[0] = 21
    engine.tick()
    assert engine.state == 'QUIET' and engine.capture is None


def test_batched_callbacks_may_share_capture_timestamp_without_resetting_stream():
    engine, _, detectors, _ = fixture()
    engine.feed(1, 'a', np.zeros(320), 1000)
    engine.feed(1, 'a', np.zeros(320), 1000)
    assert len(detectors) == 1 and not detectors[0].closed


def test_combined_voice_monitor_shares_pcm_and_routes_control_targets(tmp_path):
    events = []
    vad_calls, kws_calls = [], []

    class FakeVad:
        def __init__(self, directory, emit, clock):
            self.state = 'LISTENING'; self.closed = False
            emit({'event': 'state', 'state': 'LISTENING'})
        def tick(self): pass
        def control(self, state):
            vad_calls.append(('control', state)); self.state = state
        def feed(self, channel, participant, audio, stamp):
            vad_calls.append(('feed', channel, participant, len(audio), stamp))
        def close(self): self.closed = True

    class FakeKws:
        def __init__(self, directory, emit, clock):
            self.state = 'LISTENING'; self.closed = False; self.fail_next = False
            emit({'event': 'kws', 'status': 'ready', 'models': ['hey_tina', 'tina_oi']})
        def tick(self): pass
        def control(self, state):
            kws_calls.append(('control', state)); self.state = state
        def feed(self, channel, participant, audio, stamp, start_sample=None):
            if self.fail_next:
                raise RuntimeError('onnx exploded')
            kws_calls.append(('feed', channel, participant, len(audio), stamp, start_sample))
        def close(self): self.closed = True

    monitor = CombinedVoiceMonitor(
        tmp_path, events.append, lambda: 0.0,
        vad_factory=FakeVad, kws_factory=FakeKws,
    )
    assert [e['event'] for e in events] == ['state', 'kws']
    pcm = np.zeros(1024, dtype=np.float32)

    # In LISTENING, a single feed drives both VAD and KWS with identical PCM & start_sample.
    monitor.feed(0, 'Nguyễn An', pcm, 1000.5, start_sample=2048)
    assert vad_calls[-1] == ('feed', 0, 'Nguyễn An', 1024, 1000.5)
    assert kws_calls[-1] == ('feed', 0, 'Nguyễn An', 1024, 1000.5, 2048)

    # target='kws' transitions KWS to CAPTURING without disturbing VAD.
    monitor.control('CAPTURING', target='kws')
    assert vad_calls[-1][0] == 'feed'
    assert kws_calls[-1] == ('control', 'CAPTURING')
    monitor.feed(0, 'Nguyễn An', pcm, 1064.5, start_sample=3072)
    assert len(vad_calls) == 2 and len(kws_calls) == 2  # KWS skipped while CAPTURING

    # target='both' transitions both VAD and KWS to QUIET; target='kws' rearms KWS to LISTENING.
    monitor.control('QUIET')
    assert vad_calls[-1] == ('control', 'QUIET') and kws_calls[-1] == ('control', 'QUIET')
    monitor.control('LISTENING', target='kws')
    assert monitor.kws.state == 'LISTENING' and monitor.vad.state == 'QUIET'

    # A runtime failure in KWS emits kws:failed and disables KWS without crashing VAD.
    monitor.kws.fail_next = True
    monitor.feed(0, 'Nguyễn An', pcm, 1128.5, start_sample=4096)
    assert monitor.kws is None
    assert events[-1] == {'event': 'kws', 'status': 'failed', 'reason': 'worker_error'}
    monitor.close()
    assert monitor.vad.closed


def test_combined_voice_monitor_emits_kws_failed_when_kws_init_fails(tmp_path):
    events = []
    class FakeVad:
        def __init__(self, d, emit, c): emit({'event': 'state', 'state': 'LISTENING'})
        def tick(self): pass
        def control(self, s): pass
        def feed(self, *a): pass
        def close(self): pass
    def broken_kws(d, emit, c):
        raise ValueError('checksum mismatch')
    monitor = CombinedVoiceMonitor(tmp_path, events.append, lambda: 0.0, vad_factory=FakeVad, kws_factory=broken_kws)
    assert monitor.kws is None
    assert events == [
        {'event': 'state', 'state': 'LISTENING'},
        {'event': 'kws', 'status': 'failed', 'reason': 'init_failed'},
    ]
    monitor.close()


def test_decode_ipc_frames_handles_binary_audio_fragmented_and_mixed_with_json():
    controls, audios = [], []
    pcm1 = np.linspace(-0.5, 0.5, 16, dtype='<f4')
    pcm2 = np.linspace(0.25, -0.25, 8, dtype='<f4')
    name_bytes = 'Trần Minh'.encode('utf-8')
    bin1 = (
        BINARY_HEADER.pack(BINARY_MAGIC, BINARY_FLAG_START_SAMPLE, 0, 2, 1795897000.25, 0, len(name_bytes), 0, pcm1.nbytes)
        + name_bytes
        + pcm1.tobytes()
    )
    bin2 = (
        BINARY_HEADER.pack(BINARY_MAGIC, 0, 0, 7, 1795897064.5, 0, 0, 0, pcm2.nbytes)
        + pcm2.tobytes()
    )
    ctrl_line = (json.dumps({'type': 'control', 'state': 'CAPTURING', 'generation': 3, 'target': 'kws'}) + '\n').encode('utf-8')
    legacy_audio_line = (json.dumps({
        'type': 'audio', 'channel': 1, 'participant': 'legacy', 'stamp': 2000.0,
        'start_sample': 4096, 'audio': base64.b64encode(pcm2.tobytes()).decode('ascii'),
    }) + '\n').encode('utf-8')
    stream = ctrl_line + bin1 + legacy_audio_line + bin2

    # Feed 7 bytes at a time to exercise arbitrary partial-header / partial-payload boundaries.
    pending = bytearray()
    for i in range(0, len(stream), 7):
        pending.extend(stream[i:i + 7])
        decode_ipc_frames(pending, controls.append, lambda *a: audios.append(a))

    assert len(pending) == 0
    assert controls == [{'type': 'control', 'state': 'CAPTURING', 'generation': 3, 'target': 'kws'}]
    assert len(audios) == 3
    assert audios[0][0] == 2 and audios[0][1] == 'Trần Minh' and audios[0][3] == 1795897000.25 and audios[0][4] == 0
    assert np.array_equal(audios[0][2], pcm1)
    assert audios[1][0] == 1 and audios[1][1] == 'legacy' and audios[1][3] == 2000.0 and audios[1][4] == 4096
    assert np.array_equal(audios[1][2], pcm2)
    assert audios[2][0] == 7 and audios[2][1] is None and audios[2][3] == 1795897064.5 and audios[2][4] is None
    assert np.array_equal(audios[2][2], pcm2)

    # Reject malformed headers and oversized PCM frames.
    bad_magic = bytearray(BINARY_HEADER.pack(b'\x00X', 0, 0, 0, 1.0, 0, 0, 0, 4) + b'\x00\x00\x00\x00')
    with pytest.raises(ValueError):
        decode_ipc_frames(bad_magic, controls.append, lambda *a: audios.append(a))
    bad_size = bytearray(BINARY_HEADER.pack(BINARY_MAGIC, 0, 0, 0, 1.0, 0, 0, 0, 64004))
    with pytest.raises(ValueError):
        decode_ipc_frames(bad_size, controls.append, lambda *a: audios.append(a))
    bad_flags = bytearray(BINARY_HEADER.pack(BINARY_MAGIC, 0x02, 0, 0, 1.0, 0, 0, 0, 4) + b'\x00\x00\x00\x00')
    with pytest.raises(ValueError):
        decode_ipc_frames(bad_flags, controls.append, lambda *a: audios.append(a))


def test_question_capture_survives_pause_after_wake_phrase_and_times_out_on_pure_silence():
    """Gói C P1 #33: pausing >=1.2s after 'Hey Tina' in pre_roll must NOT prematurely truncate the
    question; genuine silence for 5s raises 'No question after wake phrase'."""
    from types import SimpleNamespace
    from tina_meeting_voice.capture import QuestionCapture

    class ScriptedVad:
        def __init__(self, responses):
            self.responses = list(responses)
        def feed(self, _audio):
            return self.responses.pop(0) if self.responses else (False, False)

    # 1) Wake phrase ended inside pre_roll (active=False, ended=True), user pauses 1.8s (90 blocks of 320 samples = 20ms),
    # then asks a 0.4s question (20 loud blocks) and finishes (ended=True, active=False).
    pause_blocks = 90
    speech_blocks = 20
    vad = ScriptedVad(
        [(False, True)]                  # pre_roll contained only "Hey Tina" (already ended)
        + [(False, False)] * pause_blocks  # 1.8s user pause (> old 1.2s premature cutoff!)
        + [(True, False)] * speech_blocks  # user speaks their question
        + [(False, True)]                  # VAD endpoints the real question
    )
    cap = QuestionCapture(SimpleNamespace(pre_roll=np.zeros(3200, dtype=np.float32)), vad, allow_pre_roll_question=False)
    assert cap.started is False
    for _ in range(pause_blocks):
        assert cap.feed(np.zeros(320, dtype=np.float32)) is None
    for _ in range(speech_blocks):
        assert cap.feed(np.full(320, 0.2, dtype=np.float32)) is None
    assert cap.started is True
    wav_bytes = cap.feed(np.zeros(320, dtype=np.float32))
    assert wav_bytes is not None and wav_bytes[:4] == b'RIFF'

    # 2) Wake phrase STILL ACTIVE at end of pre_roll (typical SileroVad behavior), user pauses 0.5s
    # so Silero emits ended=True for the wake phrase itself -> must NOT truncate at 500ms!
    vad_active_wake = ScriptedVad(
        [(True, False)]           # pre_roll ended mid-voice right after "Hey Tina"
        + [(True, False)] * 24    # 0.48s silence tail before Silero min_silence_duration=0.5s
        + [(False, True)]         # Silero ends the wake phrase itself at 0.5s
        + [(False, False)] * 40   # user pauses another 0.8s to think
        + [(True, False)] * 20    # user asks the actual question
        + [(False, True)]         # Silero ends the actual question
    )
    cap_active_wake = QuestionCapture(SimpleNamespace(pre_roll=np.zeros(3200, dtype=np.float32)), vad_active_wake, allow_pre_roll_question=False)
    for _ in range(25):  # 0.5s silence after wake phrase -> wake ends, must still wait!
        assert cap_active_wake.feed(np.zeros(320, dtype=np.float32)) is None
    assert cap_active_wake.started is False
    for _ in range(40):
        assert cap_active_wake.feed(np.zeros(320, dtype=np.float32)) is None
    for _ in range(20):
        assert cap_active_wake.feed(np.full(320, 0.2, dtype=np.float32)) is None
    assert cap_active_wake.started is True
    wav_after_pause = cap_active_wake.feed(np.zeros(320, dtype=np.float32))
    assert wav_after_pause is not None and wav_after_pause[:4] == b'RIFF'

    # 3) Wake phrase (ended in pre_roll OR active then ended at 0.5s) followed by 5s silence -> timeout ValueError.
    for init_seq in ([(False, True)], [(True, False)] * 25 + [(False, True)]):
        vad_silent = ScriptedVad(init_seq)
        cap_silent = QuestionCapture(SimpleNamespace(pre_roll=np.zeros(3200, dtype=np.float32)), vad_silent, allow_pre_roll_question=False)
        with pytest.raises(ValueError, match='No question after wake phrase'):
            for _ in range(255):  # 255 * 20ms = 5.1s
                cap_silent.feed(np.zeros(320, dtype=np.float32))

    # 4) BotVoice wires allow_pre_roll_question=False, while default preserves the 1.2s pre-roll question contract.
    engine, _, detectors, _ = fixture()
    engine.feed(1, 'a', np.ones(320), 1000)
    detectors[0].kws.trigger = True
    engine.feed(1, 'a', np.ones(320), 1020)
    assert engine.capture is not None and engine.capture.allow_pre_roll_question is False
    engine.close()

    cap_default = QuestionCapture(
        SimpleNamespace(pre_roll=np.concatenate([np.zeros(30000, dtype=np.float32), np.ones(2000, dtype=np.float32) * 0.1])),
        ScriptedVad([(False, True)] + [(False, False)] * 60),
    )
    for _ in range(59):
        assert cap_default.feed(np.zeros(320, dtype=np.float32)) is None
    assert cap_default.feed(np.zeros(320, dtype=np.float32)) is not None
