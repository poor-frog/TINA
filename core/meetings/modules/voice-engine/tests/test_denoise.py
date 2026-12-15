import numpy as np
from tina_meeting_voice.denoise import NsStream, DELAY, FRAME


class Delay:
    def __init__(self): self.buffer=np.zeros(DELAY,dtype=np.float32);self.closed=False
    def process(self,pcm):
        joined=np.concatenate([self.buffer,pcm]);self.buffer=joined[FRAME:];return joined[:FRAME]
    def close(self):self.closed=True


def test_fractional_10ms_frames_and_flush_preserve_every_sample_after_delay_compensation():
    for sizes in [[1024]*5,[1,159,161,63],[4096,17,16000]]:
        outputs=[];native=Delay();stream=NsStream(lambda seq,pcm:outputs.append((seq,pcm)),lambda:native)
        source=np.arange(sum(sizes),dtype=np.float32)/sum(sizes)
        offset=0
        for seq,size in enumerate(sizes):stream.feed(seq,source[offset:offset+size]);offset+=size
        stream.close()
        assert [seq for seq,_ in outputs]==list(range(len(sizes)))
        assert [len(pcm) for _,pcm in outputs]==sizes
        assert np.array_equal(np.concatenate([pcm for _,pcm in outputs]),source)
        assert native.closed


def test_channel_instances_do_not_share_noise_or_audio_state():
    a=[];b=[]
    first=NsStream(lambda _,pcm:a.append(pcm),Delay);second=NsStream(lambda _,pcm:b.append(pcm),Delay)
    first.feed(1,np.ones(1024,dtype=np.float32));second.feed(2,np.zeros(1024,dtype=np.float32))
    first.close();second.close()
    assert np.array_equal(a[0],np.ones(1024)) and not np.any(b[0])


def test_128_sample_model_hops_compensate_384_samples_without_losing_short_or_final_frames():
    class Delayed:
        def __init__(self):self.buffer=np.zeros(384,dtype=np.float32)
        def process(self,pcm):
            joined=np.concatenate([self.buffer,pcm]);self.buffer=joined[128:];return joined[:128]
        def close(self):pass
    for sizes in ([1024]*4+[777],[1,127,129,17]):
        got=[];stream=NsStream(lambda seq,pcm:got.append((seq,pcm)),Delayed,delay=384,frame_size=128)
        source=np.arange(sum(sizes),dtype=np.float32)/sum(sizes);offset=0
        for i,size in enumerate(sizes):stream.feed(i,source[offset:offset+size]);offset+=size
        stream.close()
        assert [len(pcm) for _,pcm in got]==list(sizes)
        np.testing.assert_array_equal(np.concatenate([pcm for _,pcm in got]),source)


def test_ns_stream_releases_native_handle_cleanly_after_mid_packet_process_failure():
    """Gói C P1 #31: if native.process() raises mid-feed, close() skips tail-pad and frees native handle."""
    class FlakyNative:
        def __init__(self):
            self.calls = 0
            self.closed = False
        def process(self, pcm):
            self.calls += 1
            if self.calls == 2:
                raise RuntimeError('NS processing failed')
            return pcm.copy()
        def close(self):
            self.closed = True

    native = FlakyNative()
    stream = NsStream(lambda _seq, _pcm: None, lambda: native)
    import pytest
    with pytest.raises(RuntimeError):
        stream.feed(1, np.ones(FRAME * 3, dtype=np.float32))
    assert stream.failed is True
    # close() must NOT raise a secondary 'NS tail not drained' error and MUST close native.
    stream.close()
    assert native.closed is True


def test_denoise_worker_flush_channel_isolates_channels_and_rejects_oversized_line(monkeypatch, capsys):
    """Gói C P0 #3 & P2 #13: flush_channel drains only the target channel without touching sibling channels."""
    import base64
    import io
    import json
    from types import SimpleNamespace
    from tina_meeting_voice import denoise_worker

    class FakeNative:
        closed_count = 0
        def __init__(self):
            self.buf = np.zeros(DELAY, dtype=np.float32)
            self.closed = False
        def process(self, pcm):
            joined = np.concatenate([self.buf, pcm]); self.buf = joined[FRAME:]; return joined[:FRAME]
        def close(self):
            if not self.closed:
                self.closed = True
                FakeNative.closed_count += 1

    monkeypatch.setattr(denoise_worker, 'NativeNs', FakeNative)
    monkeypatch.setattr(denoise_worker, 'NsStream', lambda emit: NsStream(emit, FakeNative))
    audio_b64 = base64.b64encode(np.ones(1024, dtype='<f4').tobytes()).decode()
    lines = [
        json.dumps({'type': 'audio', 'channel': 0, 'seq': 1, 'stamp': 1000, 'audio': audio_b64}),
        json.dumps({'type': 'audio', 'channel': 1, 'seq': 2, 'stamp': 1000, 'audio': audio_b64}),
        json.dumps({'type': 'flush_channel', 'channel': 0}),
        json.dumps({'type': 'flush'}),
    ]
    raw_in = ('\n'.join(lines) + '\n').encode('utf-8')
    monkeypatch.setattr(denoise_worker.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(raw_in)))
    denoise_worker.main()
    out = [json.loads(l) for l in capsys.readouterr().out.strip().splitlines()]
    assert out[0] == {'ready': True}
    assert [m['seq'] for m in out[1:]] == [1, 2]
    assert FakeNative.closed_count == 3  # 1 startup probe + ch 0 + ch 1

    # Oversized stdin line (> MAX_LINE_BYTES) raises ValueError and still closes open native streams cleanly.
    import pytest
    FakeNative.closed_count = 0
    oversized = (
        json.dumps({'type': 'audio', 'channel': 0, 'seq': 1, 'stamp': 1000, 'audio': audio_b64}).encode('utf-8')
        + b'\n'
        + b'{"type":"audio","audio":"' + b'A' * (denoise_worker.MAX_LINE_BYTES + 32) + b'"}\n'
    )
    monkeypatch.setattr(denoise_worker.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(oversized)))
    with pytest.raises(ValueError, match='exceeds bound'):
        denoise_worker.main()
    assert FakeNative.closed_count == 2  # startup probe + ch 0 cleaned up in finally

    # Unknown command type is explicitly rejected.
    FakeNative.closed_count = 0
    unknown_cmd = (json.dumps({'type': 'bogus', 'channel': 0}) + '\n').encode('utf-8')
    monkeypatch.setattr(denoise_worker.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(unknown_cmd)))
    with pytest.raises(ValueError, match='Invalid NS command'):
        denoise_worker.main()
    assert FakeNative.closed_count == 1
