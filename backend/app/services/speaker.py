"""Stateless local WeSpeaker embedding. Clustering belongs to the isolated tab."""
import threading
from functools import lru_cache

import numpy as np

from app.services import podcast_models

_lock = threading.Lock()
_session = None
_idle = None


@lru_cache(maxsize=1)
def _banks():
    mel = lambda hz: 1127 * np.log1p(hz / 700)
    bins = mel(np.arange(257) * 16000 / 512)
    edges = np.linspace(mel(20), mel(8000), 82)[:, None]
    return np.maximum(0, 1 - np.abs(bins - edges[1:-1]) / (edges[1] - edges[0])).astype('float32')


def features(audio):
    # Kaldi-compatible 25 ms frames, 10 ms shift, no dither, Hamming window.
    frames = np.lib.stride_tricks.sliding_window_view(audio,400)[::160] * 32768
    frames -= frames.mean(axis=1, keepdims=True)
    frames[:,1:] -= 0.97 * frames[:,:-1]
    frames[:,0] *= 0.03
    power = np.abs(np.fft.rfft(frames * np.hamming(400), n=512)) ** 2
    mel = np.log(np.maximum(np.einsum('tf,mf->tm',power,_banks()),1.19e-7))
    return (mel - mel.mean(axis=0)).astype('float32')[None]


def _release():
    global _session
    with _lock:
        if threading.current_thread() is _idle:
            _session = None


def embed(audio):
    global _session, _idle
    if not podcast_models.ready('av-resnet.onnx'):
        raise FileNotFoundError('Install the podcast models first')
    if not np.isfinite(audio).all() or len(audio) > 64000:
        raise ValueError('Expected up to four seconds of finite audio')
    energy = np.mean(audio[:len(audio)//320*320].reshape(-1,320)**2, axis=1)
    if np.count_nonzero(energy > 1e-5) < 28:
        return None
    with _lock:
        if _session is None:
            import onnxruntime as ort
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 2
            opts.inter_op_num_threads = 1
            opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
            _session = ort.InferenceSession(str(podcast_models.ROOT/'av-resnet.onnx'),
                                             opts, providers=['CPUExecutionProvider'])
        if _idle:
            _idle.cancel()
        _idle = threading.Timer(120, _release)
        _idle.daemon = True
        _idle.start()
        vector = _session.run(['embs'], {'feats':features(audio)})[0][0]
        norm = np.linalg.norm(vector)
        return (vector / norm).tolist() if norm > 1e-6 else None
