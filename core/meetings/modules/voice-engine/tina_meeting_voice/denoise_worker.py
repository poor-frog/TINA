"""Bounded line IPC worker. Node retains source metadata/raw frames until processed acknowledgment."""
import base64
import json
import math
import sys
from .denoise import NativeNs, NsStream
import numpy as np


MAX_LINE_BYTES = 100000


def _close_stream_safe(stream):
    try:
        stream.close()
    except Exception:
        native = getattr(stream, 'native', None)
        if native is not None:
            try:
                native.close()
            except Exception:
                pass
        raise


def main():
    states = {}
    def emit(seq, pcm):
        print(json.dumps({'seq':seq,'audio':base64.b64encode(pcm.astype('<f4').tobytes()).decode()},separators=(',',':')),flush=True)
    probe = NativeNs(); probe.close()
    print('{"ready":true}',flush=True)
    try:
        while True:
            # Bounded readline prevents unbounded RAM growth on an unterminated giant stdin line.
            line = sys.stdin.buffer.readline(MAX_LINE_BYTES + 1)
            if not line:
                break
            if len(line) > MAX_LINE_BYTES:
                raise ValueError('NS frame exceeds bound')
            value = json.loads(line)
            if not isinstance(value, dict):
                raise ValueError('Invalid NS frame')
            kind = value.get('type')
            if kind == 'flush':
                break
            if kind == 'flush_channel':
                channel = value.get('channel')
                if type(channel) is not int or not 0 <= channel < 65536:
                    raise ValueError('Invalid NS channel')
                row = states.pop(channel, None)
                if row is not None:
                    _close_stream_safe(row['stream'])
                continue
            if kind != 'audio':
                raise ValueError('Invalid NS command')
            channel, seq, stamp = value['channel'], value['seq'], value['stamp']
            if type(channel) is not int or not 0 <= channel < 65536 or type(seq) is not int or seq < 0 or not math.isfinite(stamp): raise ValueError('Invalid NS frame')
            pcm = np.frombuffer(base64.b64decode(value['audio'],validate=True),dtype='<f4')
            sample = value.get('startSample'); participant = value.get('participant')
            row = states.get(channel)
            discontinuous = row and (
                abs(stamp - row['end']) > 80
                or (sample is not None and row['sample'] is not None and abs(sample - row['sample']) > 160)
            )
            if discontinuous:
                _close_stream_safe(states.pop(channel)['stream'])
                row = None
            if row is None:
                if len(states) >= 16:
                    oldest = min(states,key=lambda key:states[key]['end'])
                    _close_stream_safe(states.pop(oldest)['stream'])
                row = {'stream':NsStream(emit)}; states[channel] = row
            row.update(end=stamp+len(pcm)/16,sample=sample+len(pcm) if sample is not None else None,participant=participant)
            row['stream'].feed(seq,pcm)
    finally:
        # Close every native handle even if one stream fails tail-draining (prevents C++ APM leaks).
        for row in list(states.values()):
            try:
                _close_stream_safe(row['stream'])
            except Exception:
                pass
        states.clear()


if __name__ == '__main__':
    try: main()
    except Exception:
        print('Noise suppression worker failed',file=sys.stderr);sys.exit(1)
