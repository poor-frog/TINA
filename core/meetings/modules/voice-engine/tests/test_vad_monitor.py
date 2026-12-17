import numpy as np
from tina_meeting_voice.vad_monitor import VadMonitor


def test_setup_makes_verified_shared_silero_readable_by_non_root_without_downloading(tmp_path,monkeypatch):
    import hashlib
    import sys
    from tina_meeting_voice import assets,bot,turn_assets
    model=tmp_path/'silero_vad.onnx';model.write_bytes(b'synthetic-model');model.chmod(0o600)
    monkeypatch.setattr(assets,'manifest',lambda:{'vad':{'sha256':hashlib.sha256(b'synthetic-model').hexdigest()}})
    monkeypatch.setattr(turn_assets,'install',lambda directory:None)
    monkeypatch.setattr(sys,'argv',['bot',str(tmp_path),'--setup','--vad-only'])
    bot.main()
    assert model.stat().st_mode&0o444==0o444


class Vad:
    def __init__(self): self.last_end_sample = None; self.active = False; self.ended = False
    def feed(self, samples): return self.active, self.ended


def test_vad_only_streams_are_isolated_and_report_source_speech_end_not_silence_tail():
    now, events, vads = [0.0], [], []
    def factory():
        value = Vad(); vads.append(value); return value
    engine = VadMonitor(None, events.append, lambda: now[0], factory)
    engine.feed(1, None, np.ones(320), 1000)
    engine.feed(2, None, np.ones(320), 1000)
    assert len(vads) == 2
    vads[0].active = True
    engine.feed(1, None, np.ones(320), 1020)
    vads[0].active = False; vads[0].ended = True; vads[0].last_end_sample = 400
    engine.feed(1, None, np.zeros(320), 1040)
    activity = [e for e in events if e.get('event') == 'activity' and e['channel'] == 1]
    assert activity[-1]['speech'] is False and activity[-1]['endMs'] == 1025
    engine.close()
    assert not engine.channels


def test_vad_only_waits_for_received_room_quiet_and_does_not_load_keyword_model():
    now, events, vads = [0.0], [], []
    def factory():
        value = Vad(); vads.append(value); return value
    engine = VadMonitor(None, events.append, lambda: now[0], factory)
    engine.control('THINKING')
    engine.feed(0, None, np.ones(320), 1000)
    assert len(vads) == 1 and engine.channels and engine.state == 'THINKING'
    engine.control('QUIET')
    for channel in range(32): engine.feed(channel, None, np.zeros(320), 1000)
    assert engine.state == 'QUIET'
    now[0] = .81; engine.feed(0, None, np.zeros(320), 1020)
    assert engine.state == 'LISTENING'


def test_endpoint_tracking_continues_during_quiet_without_early_wake_rearm():
    now, events, vads = [0.0], [], []
    def factory():
        value = Vad(); vads.append(value); return value
    engine = VadMonitor(None, events.append, lambda: now[0], factory)
    engine.control('QUIET')
    vads[0].active = True
    engine.feed(0, None, np.ones(320), 1000)
    assert engine.state == 'QUIET'
    assert events[-1]['event'] == 'activity' and events[-1]['speech'] is True
    now[0] = .3
    vads[0].active = False; vads[0].ended = True; vads[0].last_end_sample = 200
    engine.feed(0, None, np.zeros(320), 1020)
    assert engine.state == 'QUIET'
    assert events[-1]['speech'] is False and events[-1]['endMs'] == 1012.5
    now[0] = .81; vads[0].ended = False
    engine.feed(0, None, np.zeros(320), 1040)
    assert engine.state == 'LISTENING'
    engine.close()


def test_busy_vad_reports_endpoints_for_explicit_interruption_without_rearming_wake():
    events=[];vad=Vad();engine=VadMonitor(None,events.append,lambda:1,lambda:vad)
    engine.control('SPEAKING');vad.active=True
    engine.feed(2,'p',np.ones(320),1000)
    assert events[-1]['event']=='activity' and events[-1]['speech'] is True
    vad.active=False;vad.ended=True;vad.last_end_sample=320
    engine.feed(2,'p',np.zeros(320),1020)
    assert events[-1]['endMs']==1020 and engine.state=='SPEAKING'
    assert not any(e.get('state')=='LISTENING' for e in events[1:])


def test_vad_monitor_pools_and_resets_reusable_vads_without_recreating_sessions(monkeypatch):
    class ResettableVad:
        def __init__(self):
            self.last_end_sample = None
            self.resets = 0
        def reset(self):
            self.resets += 1
            self.last_end_sample = None
        def feed(self, samples):
            return False, False

    now, events, created = [0.0], [], []
    def factory():
        v = ResettableVad(); created.append(v); return v

    engine = VadMonitor(None, events.append, lambda: now[0], factory)
    assert len(created) == 1
    # Repeated speaker-glow flips and control transitions must reuse the single pooled VAD via reset().
    for i in range(10):
        engine.feed(0, f'speaker-{i}', np.zeros(320), 1000 + i * 64)
    engine.control('QUIET')
    engine.feed(0, 'speaker-after-quiet', np.zeros(320), 2000)
    now[0] = 25.0
    engine.feed(1, 'speaker-new-ch', np.zeros(320), 3000)
    assert len(created) == 1
    assert created[0].resets >= 11
    engine.close()
    assert not engine.channels and not engine._pool


def test_vad_monitor_verifies_model_path_once_on_init(monkeypatch, tmp_path):
    from tina_meeting_voice import vad_monitor
    verify_calls = []
    init_paths = []
    def fake_verify(directory):
        verify_calls.append(directory)
        return tmp_path / 'silero_vad.onnx'
    class FakeSilero:
        def __init__(self, directory, model_path=None):
            init_paths.append(model_path)
            self.last_end_sample = None
        def reset(self): pass
        def feed(self, samples): return False, False
    monkeypatch.setattr(vad_monitor, 'verify_vad', fake_verify)
    monkeypatch.setattr(vad_monitor, 'SileroVad', FakeSilero)
    engine = VadMonitor(tmp_path, lambda _: None, lambda: 0.0)
    engine.feed(0, 'a', np.zeros(320), 1000)
    engine.feed(1, 'b', np.zeros(320), 1000)
    assert len(verify_calls) == 1
    assert init_paths == [tmp_path / 'silero_vad.onnx', tmp_path / 'silero_vad.onnx']
    engine.close()


def test_silero_vad_uses_p12b_half_second_min_silence(monkeypatch, tmp_path):
    import sys
    from types import SimpleNamespace
    from tina_meeting_voice.capture import SileroVad
    captured = {}
    class FakeSileroCfg:
        model = ''
        min_silence_duration = 0.0
        min_speech_duration = 0.0
        max_speech_duration = 0.0
    class FakeVadCfg:
        def __init__(self):
            self.sample_rate = 0
            self.num_threads = 0
            self.silero_vad = FakeSileroCfg()
    def fake_vad(cfg, buffer_size_in_seconds):
        captured['min_silence'] = cfg.silero_vad.min_silence_duration
        captured['min_speech'] = cfg.silero_vad.min_speech_duration
        return SimpleNamespace(reset=lambda: None)
    monkeypatch.setitem(sys.modules, 'sherpa_onnx', SimpleNamespace(VadModelConfig=FakeVadCfg, VoiceActivityDetector=fake_vad))
    SileroVad(tmp_path, model_path=tmp_path / 'silero_vad.onnx')
    assert captured['min_silence'] == 0.5
    assert captured['min_speech'] == 0.15


def test_vad_monitor_emits_speech_false_on_reset_and_preserves_participant_across_none():
    """Gói C P1 #30: channel reset/gap/expiry/speaker-change/control must emit speech=False for active
    channels, and transient participant=None frames must not erase the prior speaker identity."""
    now, events, vads = [0.0], [], []

    class TrackVad:
        def __init__(self):
            self.active = False
            self.ended = False
            self.last_end_sample = None
            self.resets = 0
        def reset(self):
            self.resets += 1
            self.active = False
            self.ended = False
            self.last_end_sample = None
        def feed(self, samples):
            return self.active, self.ended

    def factory():
        v = TrackVad(); vads.append(v); return v

    engine = VadMonitor(None, events.append, lambda: now[0], factory)
    vads[0].active = True
    # Alice speaks on ch=0
    engine.feed(0, 'Alice', np.ones(320), 1000)
    assert events[-1]['event'] == 'activity' and events[-1]['speech'] is True

    # Transient glow-less frame with participant=None must NOT wipe 'Alice'
    engine.feed(0, None, np.ones(320), 1020)
    assert engine.channels[0]['participant'] == 'Alice'

    # Bob takes over ch=0 -> detects Alice->Bob change, emits speech=False before resetting VAD!
    before_len = len(events)
    engine.feed(0, 'Bob', np.ones(320), 1040)
    new_events = events[before_len:]
    assert any(e.get('event') == 'activity' and e['channel'] == 0 and e['speech'] is False for e in new_events), new_events

    # Make ch=0 active again, then trigger >1s timestamp gap -> must emit speech=False!
    vads[0].active = True
    engine.feed(0, 'Bob', np.ones(320), 1060)
    before_gap = len(events)
    engine.feed(0, 'Bob', np.zeros(320), 3000)
    assert any(e.get('event') == 'activity' and e['channel'] == 0 and e['speech'] is False for e in events[before_gap:])

    # Make ch=0 active again, then expire it via >20s idle -> must emit speech=False!
    vads[0].active = True
    engine.feed(0, 'Bob', np.ones(320), 3020)
    now[0] = 25.0
    before_expire = len(events)
    engine.feed(1, 'Carol', np.zeros(320), 3020)
    assert any(e.get('event') == 'activity' and e['channel'] == 0 and e['speech'] is False for e in events[before_expire:])

    # Make ch=1 active, then control('THINKING') clears channels & resets VAD WITHOUT emitting stale activity
    # under the new generation (consumers clear their own activity map on control()).
    vads[0].active = True
    engine.feed(1, 'Carol', np.ones(320), 3040)
    before_ctrl = len(events)
    engine.control('THINKING')
    assert not any(e.get('event') == 'activity' for e in events[before_ctrl:])
    assert events[-1] == {'event': 'state', 'state': 'THINKING'}
    assert not engine.channels
    engine.close()


def test_vad_monitor_suppresses_phantom_speech_on_digital_silence_while_preserving_real_speech_end():
    """Meeting 92 regression: Silero firing on 100% zero or sub--80 dBFS comfort noise must never emit
    phantom speech onset/endpoint, whereas real audible speech ending in silence still emits speech=False."""
    now, events, vads = [0.0], [], []

    def factory():
        v = Vad(); vads.append(v); return v

    engine = VadMonitor(None, events.append, lambda: now[0], factory)
    # Feed sub-floor comfort noise (-87 dBFS, rms=4.5e-5 < 1e-4) then pure zeros while Silero hallucinates.
    vads[0].active = True
    engine.feed(0, 'Speaker', np.full(1024, 4.5e-5, dtype=np.float32), 1000)
    engine.feed(0, 'Speaker', np.zeros(1024, dtype=np.float32), 1064)
    vads[0].active = False; vads[0].ended = True; vads[0].last_end_sample = 1500
    engine.feed(0, 'Speaker', np.zeros(1024, dtype=np.float32), 1128)
    assert not any(e.get('event') == 'activity' for e in events), events

    # Real audible speech followed by >700ms silence -> phantom onset after grace window is suppressed.
    vads[0].active = False; vads[0].ended = False
    engine.feed(0, 'Speaker', np.full(1024, 0.05, dtype=np.float32), 1192)  # audible up to 1256ms
    for i in range(1, 14):  # advance >800ms of zeros (1256 -> 2024ms)
        engine.feed(0, 'Speaker', np.zeros(1024, dtype=np.float32), 1192 + i * 64)
    vads[0].active = True
    engine.feed(0, 'Speaker', np.zeros(1024, dtype=np.float32), 2088)
    assert not any(e.get('event') == 'activity' for e in events), events

    # Now real audible speech triggers onset and later ends in silence (active=True -> False must emit).
    vads[0].active = True; vads[0].ended = False
    engine.feed(0, 'Speaker', np.full(1024, 0.05, dtype=np.float32), 2152)
    assert events[-1]['event'] == 'activity' and events[-1]['speech'] is True
    vads[0].active = False; vads[0].ended = True; vads[0].last_end_sample = engine.channels[0]['samples']
    engine.feed(0, 'Speaker', np.zeros(1024, dtype=np.float32), 2216)
    assert events[-1]['event'] == 'activity' and events[-1]['speech'] is False
    engine.close()
