"""Optional podcast assets. Run python -m app.services.podcast_models to install."""
import hashlib
import os
import sys
import tempfile
import urllib.request
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2] / 'checkpoints' / 'podcast'
PIPER = 'rhasspy/piper-voices/resolve/fec14c5593f04daee96577858146fbe02efa85b3'
SPEAKER = 'Wespeaker/wespeaker-voxceleb-resnet34/resolve/ff1ac5bca8ef11e90662b879aa923979e0bd277b'
VOICES = {'te-IN': 'venkatesh', 'hi-IN': 'priyamvada'}
ASSETS = {
    'av-resnet.onnx': (SPEAKER + '/voxceleb_resnet34.onnx', 26534127,
                       '9fea6516d7ad6bf0a76c7689f5a49b65d330fad6dde96c91bb4435ffbfe056a1'),
}
for lang, voice, weights, config, size in [
    ('te', 'venkatesh','dfaa5b7833cd48d946f3fe18c9c934aaa4e8590aac6922fddf34783a694c3c87',
     '59bad556763d1f24b3434201d7bdee275bb1a70db3e1c65d38e6c3d39b224343',4973),
    ('hi', 'priyamvada','aa63bcf2cd493b55a450f280e23cf77f03afc9af7015e6e5acd43b652f166c88',
     '5efc0ccf7529f3528996d46e0fac1f969f681d44a8e55bfa6236ff8841b5d52d',4973),
]:
    prefix = f'{PIPER}/{lang}/{lang}_IN/{voice}/medium/{lang}_IN-{voice}-medium.onnx'
    ASSETS[voice+'.onnx'] = (prefix,63516050,weights)
    ASSETS[voice+'.onnx.json'] = (prefix+'.json',size,config)


@lru_cache(maxsize=16)
def verify(path, digest, mtime):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest() == digest


def ready(name):
    _, size, digest = ASSETS[name]
    path = ROOT / name
    try:
        st = path.stat()
        return st.st_size == size and verify(path,digest,st.st_mtime_ns)
    except OSError:
        return False


def voices():
    return {lang: name for lang,name in VOICES.items()
            if ready(name+'.onnx') and ready(name+'.onnx.json')}


def install(name):
    if ready(name):
        return
    ROOT.mkdir(parents=True,exist_ok=True)
    url, size, digest = ASSETS[name]
    with tempfile.NamedTemporaryFile(dir=ROOT,delete=False) as f:
        tmp = Path(f.name)
    try:
        with urllib.request.urlopen('https://huggingface.co/'+url,timeout=90) as response, tmp.open('wb') as out:
            while chunk := response.read(1024**2):
                out.write(chunk)
                if out.tell() > size:
                    raise ValueError('Unexpected model size')
        if tmp.stat().st_size != size or not verify(tmp,digest,tmp.stat().st_mtime_ns):
            raise ValueError('Model verification failed for '+name)
        os.replace(tmp,ROOT/name)
    finally:
        tmp.unlink(missing_ok=True)


if __name__ == '__main__':
    if sys.argv[1:] != ['--install']:
        sys.exit('Review model terms in README.md first, then pass --install to fetch ~154 MB.')
    for name in ASSETS:
        install(name)
        print('verified', name, flush=True)
