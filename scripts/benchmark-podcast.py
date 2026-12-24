"""Linux, psutil, espeak-ng, FFmpeg and Xvfb. Run from project root."""
import json, os, socket, statistics, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path
import psutil

seconds = int(sys.argv[1]) if len(sys.argv) > 1 else 600
with tempfile.TemporaryDirectory() as directory:
    folder = Path(directory)
    inputs = []
    for i,(voice,text) in enumerate([
        ('en-us+m3','Welcome to the morning news.'),
        ('en-us+f3','The meeting will start at nine thirty.'),
        ('en-us+m3','The price will not change on Monday.'),
        ('en-us+f3','Thank you for joining us today.')]):
        file = str(folder / f'{i}.wav')
        subprocess.run(['espeak-ng','-v',voice,'-s','145','-w',file,text],check=True)
        inputs.extend(['-i',file])
    def ffmpeg(*args):
        subprocess.run(['ffmpeg','-loglevel','error',*args],check=True)
    audio = str(folder/'turns.wav')
    ffmpeg(*inputs,'-filter_complex',''.join(f'[{i}:a]apad,atrim=end=4[a{i}];' for i in range(4))+
           '[a0][a1][a2][a3]concat=n=4:v=0:a=1',audio)
    clip = str(folder/'news.webm')
    ffmpeg('-f','lavfi','-i','color=black:s=320x180:r=15','-stream_loop','-1','-i',audio,
           '-t',str(seconds+20),'-c:v','libvpx','-deadline','realtime','-c:a','libopus',clip)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = str(sock.getsockname()[1])
    env = dict(os.environ,HF_HUB_OFFLINE='1',SARVAM_API_KEY='',AV_ENGINE='http://127.0.0.1:'+port,
               AV_CLIP=clip,AV_SECONDS=str(seconds))
    processes = []
    def start(args,**kwargs):
        proc = subprocess.Popen(args,env=env,**kwargs)
        processes.append(proc)
        return proc
    try:
        service = start(['venv/bin/python','-m','uvicorn','app.main:app','--host','127.0.0.1',
                         '--port',port,'--log-level','warning'],cwd='backend')
        for _ in range(60):
            try:
                with urllib.request.urlopen(env['AV_ENGINE']+'/api/v1/health',timeout=2) as response:
                    health = json.load(response)
                    assert health['speaker_available'] and 'te-IN' in health['second_voices']
                    break
            except OSError:
                time.sleep(.25)
        else:
            raise RuntimeError('backend unavailable')
        for mode in ('baseline','enabled'):
            start(['xvfb-run','-a','node','extension/tests/e2e/podcast.cjs',mode])
        def measure(proc):
            root = psutil.Process(proc.pid)
            pss = cpu = 0
            for child in [root]+root.children(recursive=True):
                try:
                    pss += child.memory_full_info().pss
                    t = child.cpu_times()
                    cpu += t.user + t.system
                except psutil.NoSuchProcess:
                    pass
            return pss/1e6,cpu
        samples = []
        begin = time.monotonic()
        while all(p.poll() is None for p in processes):
            time.sleep(5)
            if any(p.poll() is not None for p in processes): break
            (backend,c1),(baseline,c2),(enabled,c3) = map(measure,processes)
            samples.append([backend,baseline,enabled,backend+enabled-baseline,c1+c3-c2])
            if len(samples)%6==0:
                print('sample MB', [round(x) for x in samples[-1][:4]],flush=True)
        for proc in processes[1:]:
            if proc.wait(timeout=20): raise RuntimeError('browser run failed')
        steady = samples[min(6,len(samples)//2):]
        print('median MB backend baseline enabled incremental',
              [round(statistics.median(x)) for x in list(zip(*steady))[:4]],
              'peak incremental MB',round(max(row[3] for row in samples)),
              'approx extra CPU cores',round(samples[-1][4]/(time.monotonic()-begin),2))
    finally:
        for proc in reversed(processes):
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=12)
