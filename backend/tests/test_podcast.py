"""Offline tests. Optional model checks run when weights are installed."""
import asyncio
import base64
import io

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient
from app.main import app
from app.services import piper_models, piper_tts, podcast_models, speaker


def test_reject_other_language_and_paths():
    client = TestClient(app)
    if piper_models.is_available('te-IN'):
        for voice in ('priyamvada', '../untrusted'):
            res = client.post('/api/v1/tts/piper', json={
                'target_lang': 'te-IN', 'text': 'హలో', 'voice_id': voice})
            assert res.status_code == 422


def test_features_and_window_bounds():
    assert speaker.features(np.zeros(16000,dtype='float32')).shape == (1,98,80)
    if not podcast_models.ready('av-resnet.onnx'):
        pytest.skip('Optional embedding model unavailable')
    assert speaker.embed(np.zeros(16000,dtype='float32')) is None
    with pytest.raises(ValueError):
        speaker.embed(np.zeros(64001,dtype='float32'))
    stream = io.BytesIO()
    sf.write(stream, np.sin(np.arange(16000)*.1)*.2,16000,format='WAV')
    response = TestClient(app).post('/api/v1/asr/speaker',json={
        'audio':base64.b64encode(stream.getvalue()).decode()})
    assert response.status_code == 200
    assert set(response.json()) == {'ok','embedding'}
    assert len(response.json()['embedding']) == 256


@pytest.mark.parametrize('lang,text',[('te-IN','నమస్కారం'),('hi-IN','नमस्ते')])
def test_real_voices(lang,text):
    voice = podcast_models.voices().get(lang)
    if not voice or not piper_models.is_available(lang):
        pytest.skip('Optional voice pair missing')
    resident = []
    for label in (None,voice,None):
        audio, duration = asyncio.run(piper_tts.synthesize(text,lang,voice_id=label))
        assert audio.startswith(b'RIFF') and duration > 0
        resident.append(piper_tts._state['voice'])
        assert len(piper_tts._voices) <= 2
    assert resident[0] is resident[2] and resident[0] is not resident[1]
