// AakashVani popup logic
const $ = (id) => document.getElementById(id);

const els = {
  status: $('status'),
  statusDot: $('status-dot'),
  statusText: $('status-text'),
  warning: $('warning'),
  warningText: $('warning-text'),
  videoStatus: $('video-status'),
  mode: $('mode'),
  language: $('language'),
  ttsEngine: $('tts-engine'),
  apiKey: $('api-key'),
  cloudFallback: $('cloud-fallback'),
  asrFallback: $('asr-fallback'),
  asrStatusHint: $('asr-status-hint'),
  ducking: $('ducking'),
  volVal: $('vol-val'),
  engineUrl: $('engine-url'),
  cacheWindow: $('cache-window'),
  cacheWindowVal: $('cache-window-val'),
  latePolicy: $('late-policy'),
  maxCacheEntries: $('max-cache-entries'),
  persistentCache: $('persistent-cache'),
};

const DEFAULTS = {
  mode: 'auto',
  language: 'te-IN',
  ttsBackend: 'piper',
  apiKey: '',
  cloudFallback: false,
  asrFallback: false,
  syncBuffer: 0,
  twoVoices: false,
  podcastSpeakers: false,
  originalVolume: 0,
  engineUrl: 'http://127.0.0.1:8000',
  cacheWindow: 30,
  latePolicy: 'reschedule',
  maxCacheEntries: 20,
  persistentCache: true,
};

function setStatus(kind, text) {
  els.status.className = `status ${kind}`;
  els.statusDot.className = `dot ${kind === 'ok' ? 'green' : kind === 'err' ? 'red' : 'yellow'}`;
  els.statusText.textContent = text;
}

function setVideoStatus(kind, text) {
  els.videoStatus.className = `video-badge ${kind}`;
  els.videoStatus.textContent = text;
}

function showWarning(text) {
  if (!text) { els.warning.style.display = 'none'; return; }
  els.warningText.textContent = text;
  els.warning.style.display = 'flex';
}

function isValidEngineUrl(v) {
  try {
    const u = new URL(v);
    return ['localhost','127.0.0.1'].includes(u.hostname) && u.protocol === 'http:' &&
      !u.username && !u.password && u.href === u.origin + '/';
  } catch { return false; }
}

let health;
function showVoice() {
  const lang = els.language.value;
  const local = els.ttsEngine.value === 'piper';
  const installed = lang === 'kn-IN' ? health?.indic_tts_available :
    health?.piper_voices_available?.includes(lang);
  const downloadable = health?.piper_languages?.includes(lang);
  els.language.querySelector('[value="ta-IN"]').disabled = local;
  $('two-voices').disabled = $('podcast-speakers').checked;
  const second = health?.second_voices?.[lang];
  const first = {'te-IN':'Maya','hi-IN':'Pratham'}[lang];
  $('speaker-status').textContent = !local || !first ? 'Requires Telugu or Hindi and local Piper.' :
    !installed ? 'Install the primary Piper voice first.' :
    health?.speaker_available && second ? 'Available voices · ' + first + ' and ' + second :
    'Single voice only. See README for podcast model setup.';
  els.cloudFallback.disabled = els.mode.value !== 'auto';
  $('prepare').hidden = !local || installed || !downloadable || els.mode.value === 'off';
  $('voice-status').textContent = !local ? 'Paid voice. Translated text goes to Sarvam.' :
    lang === 'ta-IN' ? 'Tamil requires cloud speech. Choose another language for local use.' :
    !health ? 'Voice availability unknown' : installed ? 'Local voice installed' :
    downloadable ? 'Voice download required' : 'Local voice unavailable. Check model files.';
}

async function checkServer() {
  health = null;
  showVoice();
  setStatus('loading', 'Checking server...');
  showWarning('');
  const engine = els.engineUrl.value || DEFAULTS.engineUrl;
  if (!isValidEngineUrl(engine)) {
    setStatus('err', 'Use a local HTTP engine address');
    return false;
  }
  try {
    const res = await fetch(`${new URL(engine).origin}/api/v1/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      setStatus('ok', 'Engine running');
      try {
        const data = await res.json();
        health = data;
        showVoice();
        if (data.asr_available) {
          els.asrStatusHint.textContent = `ASR available (model ${data.asr_model || 'base'}${data.asr_initialized ? ', loaded' : ''})`;
        } else {
          els.asrStatusHint.textContent = 'ASR dependency not installed — run ./venv/bin/pip install -r requirements-asr.txt';
        }
      } catch (_) {}
      return true;
    }
  } catch (_) { /* fallthrough */ }
  setStatus('err', 'Engine not reachable');
  showWarning('Start the backend: cd backend && ./venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000');
  return false;
}

async function checkVideo() {
  els.videoStatus.textContent = 'Checking video...';
  els.videoStatus.className = 'video-badge missing';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !tab.url || !/^https?:\/\//.test(tab.url)) {
      setVideoStatus('missing', 'No video page');
      return;
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const v = document.querySelector('video');
        return v ? { found: true, paused: v.paused, src: !!v.src || !!v.currentSrc } : { found: false };
      },
    });
    const info = results && results[0] && results[0].result;
    if (info && info.found) {
      setVideoStatus('found', info.paused ? 'Video found (paused)' : 'Video playing');
      const report = await chrome.tabs.sendMessage(tab.id, {type:'GET_METRICS_REPORT'}).catch(() => null);
      const stats = report?.scheduler;
      if (stats) {
        const delay = stats.segmentsPlayed ? (stats.avgLatenessMs / 1000).toFixed(1) + ' s average delay' : 'Waiting for audio';
        $('playback-stats').textContent = els.mode.value === 'off' ? 'Dubbing off' :
          (report.videoBuffer ? 'Buffer ' + report.videoBuffer.status + ' (' +
            report.videoBuffer.delaySeconds.toFixed(1) + ' s) · ' : '') +
          (report.translationProvider ? 'Translation via ' + report.translationProvider + ' · ' : '') +
          (report.speakerCount ? report.speakerCount + ' speaker profiles · ' : '') +
          delay + ' · ' + report.droppedPhrases + ' dropped phrases · ' + stats.syncMisses + ' sync misses';
      }
    } else {
      setVideoStatus('warning', 'No video on this tab (open a YouTube video)');
    }
  } catch (e) {
    setVideoStatus('warning', 'Cannot inspect this tab (browser pages are restricted)');
  }
}

async function loadSettings() {
  const saved = await chrome.storage.local.get([...Object.keys(DEFAULTS), 'authError']);
  const settings = { ...DEFAULTS, ...saved };
  // Migrate the removed Verba backend to Piper so a stale stored value does
  // not silently route TTS to the Sarvam endpoint.
  if (settings.ttsBackend === 'verba') {
    settings.ttsBackend = 'piper';
    chrome.storage.local.set({ ttsBackend: 'piper' });
  }
  els.mode.value = settings.mode;
  els.language.value = settings.language;
  els.ttsEngine.value = settings.ttsBackend;
  els.apiKey.value = settings.apiKey;
  els.cloudFallback.checked = settings.cloudFallback;
  els.asrFallback.checked = settings.asrFallback;
  $('sync-buffer').value = String(settings.syncBuffer);
  $('podcast-speakers').checked = !!settings.podcastSpeakers;
  $('podcast-speakers').onchange = e => saveSetting('podcastSpeakers', e.target.checked);
  $('two-voices').checked = settings.twoVoices;
  $('two-voices').onchange = e => saveSetting('twoVoices', e.target.checked);
  els.ducking.value = settings.originalVolume;
  els.volVal.textContent = `${settings.originalVolume}%`;
  els.engineUrl.value = settings.engineUrl;
  els.cacheWindow.value = settings.cacheWindow;
  els.cacheWindowVal.textContent = `${settings.cacheWindow}s`;
  els.latePolicy.value = settings.latePolicy;
  els.maxCacheEntries.value = settings.maxCacheEntries;
  els.persistentCache.checked = settings.persistentCache;
  if (saved.authError) showWarning(saved.authError);
  checkTtsConfig();
}

function saveSetting(key, value) {
  showVoice();
  chrome.storage.local.set({ [key]: value });
  // clear circuit-breaker on key/mode change
  if (key === 'apiKey' || key === 'mode') chrome.storage.local.remove('authError');
  if (key === 'ttsBackend' || key === 'apiKey' || key === 'mode') checkTtsConfig();
}

function checkTtsConfig() {
  const engine = els.ttsEngine.value;
  const mode = els.mode.value;
  const apiKey = els.apiKey.value.trim();
  if ((engine === 'sarvam' || mode === 'cloud') && !apiKey) {
    showWarning('Sarvam cloud mode requires an API key — paste it in the API Key field above.');
  } else {
    showWarning('');
  }
}

// Persist the API key while typing (debounced) so closing the popup right after
// pasting still saves it. The `change` event alone misses that case.
let _apiKeyTimer = null;
function saveApiKeySoon() {
  clearTimeout(_apiKeyTimer);
  _apiKeyTimer = setTimeout(() => saveSetting('apiKey', els.apiKey.value.trim()), 300);
}

function bindEvents() {
  $('sync-buffer').onchange = e => saveSetting('syncBuffer', Number(e.target.value));
  els.mode.addEventListener('change', () => { saveSetting('mode', els.mode.value); checkVideo(); });
  els.language.addEventListener('change', () => saveSetting('language', els.language.value));
  els.ttsEngine.addEventListener('change', () => saveSetting('ttsBackend', els.ttsEngine.value));
  els.apiKey.addEventListener('input', saveApiKeySoon);
  els.apiKey.addEventListener('change', () => saveSetting('apiKey', els.apiKey.value.trim()));
  els.cloudFallback.addEventListener('change', () => saveSetting('cloudFallback', els.cloudFallback.checked));
  els.asrFallback.addEventListener('change', async () => {
    const enabled = els.asrFallback.checked;
    saveSetting('asrFallback', enabled);
    showWarning('');
  });
  els.ducking.addEventListener('input', () => {
    els.volVal.textContent = `${els.ducking.value}%`;
    saveSetting('originalVolume', Number(els.ducking.value));
  });
  els.cacheWindow.addEventListener('input', () => {
    els.cacheWindowVal.textContent = `${els.cacheWindow.value}s`;
    saveSetting('cacheWindow', Number(els.cacheWindow.value));
  });
  els.latePolicy.addEventListener('change', () => saveSetting('latePolicy', els.latePolicy.value));
  els.maxCacheEntries.addEventListener('change', () => saveSetting('maxCacheEntries', Number(els.maxCacheEntries.value)));
  els.persistentCache.addEventListener('change', () => saveSetting('persistentCache', els.persistentCache.checked));
  $('clear-history').onclick = async () => {
    const store = chrome.storage.local;
    try {
      els.persistentCache.checked = false;
      await store.set({persistentCache:false, clearReplayAt:Date.now()});
      const keys = store.getKeys ? await store.getKeys() : Object.keys(await store.get(null));
      await store.remove(keys.filter(k => k.startsWith('avReplay3:')));
      $('clear-history').textContent = 'Extension replay history cleared';
    } catch { showWarning('Could not clear history. Please retry.'); }
  };
  $('prepare').onclick = async () => {
    $('prepare').disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({type:'PREPARE_LANGUAGE', language:els.language.value, backend:'piper'});
      if (!response?.ok) showWarning('Voice preparation failed. Check your engine and connection.');
    } catch { showWarning('Voice preparation unavailable.'); }
    finally { $('prepare').disabled = false; }
  };
  els.engineUrl.addEventListener('change', () => {
    const v = els.engineUrl.value.trim();
    if (v && !isValidEngineUrl(v)) {
      showWarning('Use HTTP on localhost or 127.0.0.1 — e.g. http://127.0.0.1:8000');
      return;
    }
    saveSetting('engineUrl', v || DEFAULTS.engineUrl);
    checkServer();
  });
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'CHECKPOINT_PROGRESS') {
      if (msg.lang !== els.language.value) return;
      if (msg.status === 'downloading') {
        setVideoStatus('warning', `Downloading ${msg.lang} voice... ${msg.progress ?? 0}%`);
      } else if (msg.status === 'ready') {
        checkServer();
        checkVideo();
      } else if (msg.status === 'error') {
        setVideoStatus('missing', `Voice download failed: ${msg.error}`);
      }
    }
    if (msg.type === 'AUTH_ERROR') {
      showWarning(msg.error);
    }
    if (msg.type === 'TRANSLATION_ERROR') {
      const err = msg.error;
      const msgText = err && err.message ? err.message : String(err || 'Translation failed');
      showWarning(msgText);
    }
    if (msg.type === 'ASR_ERROR') {
      showWarning(`ASR fallback error (${msg.code})`);
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  bindEvents();
  checkServer().then(ok => { if (ok) checkVideo(); });
});
