// AakashVani background orchestrator (MV3 service worker).
// Architecture:
//   - Translation: offscreen document (has page context → window.Translator) or Sarvam backend
//   - TTS: local Piper ONNX via POST /api/v1/tts/piper
//   - Service worker coordinates everything but never touches Translator API directly
//
// Tracks the YouTube tab that has the content script loaded.
let _youtubeTabId = null;

const DEFAULT_ENGINE = 'http://127.0.0.1:8000';
const OFFSCREEN_PATH = 'offscreen.html';

let sarvamBlocked = false;

chrome.storage.onChanged.addListener((changes) => {
  if (changes.apiKey || changes.mode) {
    sarvamBlocked = false;
    chrome.storage.local.remove('authError');
  }
});

// Called by content script when it loads on a YouTube page
function setYoutubeTabId(tabId) {
  _youtubeTabId = tabId;
  console.log('[AakashVani] YouTube tab registered:', tabId);
}

function getYoutubeTabId() {
  return _youtubeTabId;
}

// Tabs the content script is allowed to run on (YouTube + local E2E fixture).
function _isDubbingTabUrl(url) {
  return typeof url === 'string' && (
    url.includes('youtube.com') ||
    url.includes('localhost:8080') ||
    url.includes('127.0.0.1:8080')
  );
}

async function getActiveYoutubeTab() {
  // Prefer the registered YouTube tab
  if (_youtubeTabId) {
    try {
      const tab = await chrome.tabs.get(_youtubeTabId);
      if (tab && tab.url && _isDubbingTabUrl(tab.url)) {
        return tab;
      }
    } catch (e) {
      // Tab might be closed
      _youtubeTabId = null;
    }
  }
  // Fallback: find any YouTube tab (or the local E2E fixture page)
  const tabs = await chrome.tabs.query({ url: ['https://www.youtube.com/*', 'http://localhost:8080/*', 'http://127.0.0.1:8080/*'] });
  if (tabs.length > 0) {
    _youtubeTabId = tabs[0].id;
    return tabs[0];
  }
  return null;
}

async function getSettings() {
  return chrome.storage.local.get(['mode', 'language', 'apiKey', 'cloudFallback', 'ducking', 'engineUrl']);
}

async function getEngineUrl() {
  const { engineUrl } = await chrome.storage.local.get('engineUrl');
  const url = (engineUrl || DEFAULT_ENGINE).trim();
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    return url;
  } catch {
    console.warn('[AakashVani] invalid engineUrl, falling back to', DEFAULT_ENGINE);
    return DEFAULT_ENGINE;
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

// ---- Offscreen document lifecycle (race-safe) ----
let _offscreenCreating = null;
async function ensureOffscreenDocument(reasons = ['DOM_PARSER']) {
  if (await chrome.offscreen.hasDocument().catch(() => false)) return;
  if (_offscreenCreating) { await _offscreenCreating.catch(()=>{}); return; }
  _offscreenCreating = (async () => {
    if (await chrome.offscreen.hasDocument().catch(() => false)) return;
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons,
        justification: reasons.includes('USER_MEDIA')
          ? 'Capturing active-tab audio for ASR fallback when video captions are unavailable, plus translation orchestrator'
          : 'Chrome Translator API requires page context (not available in service workers)',
      });
      await new Promise((r) => setTimeout(r, 250));
    } catch (e) {
      // "Only a single offscreen document" — another caller won the race, ignore
      if (!String(e.message).includes('single offscreen')) throw e;
    }
  })();
  try { await _offscreenCreating; } finally { _offscreenCreating = null; }
}

// ---- Route translation to offscreen document ----
async function translateViaOffscreen(payload, retries = 2) {
  await ensureOffscreenDocument();
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        // The first local IndicTrans2 request may download the model; allow
        // enough time for that one-time cost.
        const timeout = setTimeout(() => reject(new Error('offscreen translate timeout (60s)')), 60000);
        chrome.runtime.sendMessage({ type: 'EXECUTE_TRANSLATE', payload }, (response) => {
          clearTimeout(timeout);
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      });
    } catch (e) {
      const msg = String(e.message || e);
      // Only a lost receiver is retryable. Timeouts and translation errors
      // must surface immediately instead of blocking for ~3 minutes.
      if (!msg.includes('Receiving end does not exist') || attempt === retries) throw e;
      console.warn(`[AakashVani] offscreen document lost, recreating (attempt ${attempt + 1}/${retries})`);
      try { await ensureOffscreenDocument(); } catch (_) {}
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

// ---- TTS (Piper ONNX + Sarvam AI Bulbul) ----
async function synthesizeSpeech(text, language, backend = 'piper', apiKey = '') {
  const engine = await getEngineUrl();
  const isPiper = backend === 'piper';
  const isSarvam = backend === 'sarvam';
  // Piper has no Kannada voice; route Kannada to the local Indic Tiny TTS model.
  const isIndicTiny = isPiper && language === 'kn-IN';

  // Choose the correct endpoint path
  const path = isIndicTiny
    ? '/api/v1/tts/indic'
    : (isPiper ? '/api/v1/tts/piper' : '/api/v1/tts');

  const body = { text, target_lang: language || 'te-IN' };

  // Forward the Sarvam API key only when calling the Sarvam TTS endpoint.
  // The key is never logged and never echoed back to the client.
  if (isSarvam && apiKey) {
    body.sarvam_api_key = apiKey;
  }

  // Cloud TTS can be slower than local ONNX, especially on a cold start.
  const timeoutMs = isSarvam ? 30000 : 10000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${engine}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (res.status === 503) {
      const err = await res.json().catch(() => ({}));
      const detail = err.detail || {};
      // checkpoint_missing = voice downloadable (Piper); piper_voice_missing = no voice exists (permanent)
      if (detail.checkpoint_missing) {
        prepareCheckpoint(detail.checkpoint_missing, backend).catch(() => {});
        throw new Error(`checkpoint_preparing:${detail.checkpoint_missing}`);
      }
      throw new Error(`tts 503: ${JSON.stringify(detail).slice(0, 200)}`);
    }
    if (!res.ok) throw new Error(`tts ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const data = await res.json();
    if (!data.audio_base64) throw new Error(data.detail || 'no audio_base64 in TTS response');
    return data;
  } catch (e) {
    clearTimeout(timeout);
    if (e.name === 'AbortError') throw new Error(`tts timeout (${timeoutMs / 1000}s)`);
    throw e;
  }
}

// ---- STREAMING TTS (Piper) ----
// Streams audio chunks as they're generated, forwards them to content script for playback.
// Returns { ok: true, duration, chunks } on success, or throws on failure.
async function synthesizeSpeechStream(text, language, tabId) {
  const engine = await getEngineUrl();
  const path = '/api/v1/tts/piper/stream';
  const body = { text, target_lang: language || 'te-IN' };
  
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000); // Longer timeout for streaming
  
  try {
    const res = await fetch(`${engine}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(`tts stream ${res.status}: ${err.message || err.detail || 'stream failed'}`);
    }
    
    // Read streaming response: framed as [4-byte LE length][PCM16 bytes]... final chunk = 0 length
    const reader = res.body.getReader();
    const sampleRate = parseInt(res.headers.get('X-Audio-Sample-Rate') || '22050', 10);
    const channels = parseInt(res.headers.get('X-Audio-Channels') || '1', 10);
    
    let chunkCount = 0;
    let totalDuration = 0;
    let buffer = new Uint8Array(0);
    
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      
      // Append new data to buffer
      const newBuffer = new Uint8Array(buffer.length + value.length);
      newBuffer.set(buffer);
      newBuffer.set(value, buffer.length);
      buffer = newBuffer;
      
      // Parse frames: [4-byte LE length][PCM16 data]...
      while (buffer.length >= 4) {
        const length = buffer[0] | (buffer[1] << 8) | (buffer[2] << 16) | (buffer[3] << 24);
        if (length === 0) {
          // Final chunk marker
          chrome.tabs.sendMessage(tabId, { type: 'TTS_STREAM_END', totalDuration, chunkCount });
          return { ok: true, duration: totalDuration, chunks: chunkCount };
        }
        if (buffer.length < 4 + length) {
          // Need more data
          break;
        }
        // Extract PCM16 chunk
        const pcm16 = buffer.slice(4, 4 + length);
        buffer = buffer.slice(4 + length);
        
        // Calculate chunk duration and accumulate
        const chunkDuration = pcm16.length / 2 / channels / sampleRate; // seconds
        totalDuration += chunkDuration;
        
        // Send chunk to content script for playback
        chrome.tabs.sendMessage(tabId, {
          type: 'TTS_STREAM_CHUNK',
          pcm16: Array.from(pcm16),
          sampleRate,
          channels,
          chunkIndex: chunkCount
        });
        chunkCount++;
      }
    }
    
    // If stream ended without explicit 0-length marker, send end
    chrome.tabs.sendMessage(tabId, { type: 'TTS_STREAM_END', totalDuration, chunkCount });
    return { ok: true, duration: totalDuration, chunks: chunkCount };
    
  } catch (e) {
    clearTimeout(timeout);
    throw e;
  }
}

async function prepareCheckpoint(lang, backend = 'piper') {
  const engine = await getEngineUrl();
  const isPiper = backend === 'piper';
  const start = await fetch(`${engine}/api/v1/${isPiper ? 'tts/piper' : 'tts'}/prepare`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lang }),
  });
  const startData = await start.json().catch(() => ({}));
  if (!start.ok) return { ok: false, error: startData.detail || `prepare ${start.status}` };
  for (let i = 0; i < 300; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const st = await fetch(`${engine}/api/v1/${isPiper ? 'tts/piper' : 'tts'}/prepare/status?lang=${encodeURIComponent(lang)}`).then((r) => r.json()).catch(() => null);
    if (!st) continue;
    chrome.runtime.sendMessage({ type: 'CHECKPOINT_PROGRESS', lang, backend, status: st.status, progress: st.progress, error: st.error }).catch(() => {});
    if (st.status === 'ready') return { ok: true };
    if (st.status === 'error') return { ok: false, error: st.error };
  }
  return { ok: false, error: 'checkpoint download timed out' };
}

// ---- Proactive language warm-up (single-flight per language) ----
const _warmingLanguages = new Set();
async function warmLanguage(language, backend) {
  if (!language) return { ok: false, error: 'no language' };
  if (_warmingLanguages.has(language)) return { ok: true, skipped: true };
  _warmingLanguages.add(language);
  const result = { ok: true, translator: null, checkpoint: null };
  try {
    // 1) Warm the offscreen Chrome Translator for the target language.
    try {
      await ensureOffscreenDocument();
      result.translator = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'PREPARE_TRANSLATOR', language }, (resp) => {
          if (chrome.runtime.lastError) return resolve(false);
          resolve(!!(resp && resp.ok));
        });
      });
    } catch (_) {
      result.translator = false;
    }
    // 2) Kick off Piper/Indic checkpoint preparation in the background
    //    (fire-and-forget: it polls the backend until ready on its own).
    if (backend !== 'sarvam') {
      prepareCheckpoint(language, backend || 'piper')
        .then((r) => { console.log(`[AakashVani] warm-up ${language}: checkpoint ${r && r.ok ? 'ready' : 'pending/failed'}`); })
        .catch(() => {});
      result.checkpoint = 'started';
    }
  } finally {
    _warmingLanguages.delete(language);
  }
  return result;
}

// ---- ASR fallback: capture active-tab audio → local Whisper transcription ----
// Flow (user gesture required):
//   popup toggle (ASR_ENABLE) → tabCapture.getMediaStreamId → offscreen document
//   → getUserMedia(tab stream) → AudioContext 16 kHz → PCM chunks (~2 s)
//   → ASR_CHUNK → POST {engine}/api/v1/asr → ASR_RESULT broadcast → dub pipeline.
// Every failure mode surfaces as ASR_ERROR with a stable code.

function asrError(code, message) {
  return { ok: false, error: { code, message: String(message || code) } };
}

async function startASR(tabId) {
  if (!chrome.tabCapture || !chrome.tabCapture.getMediaStreamId) {
    return asrError('asr_tabcapture_unavailable',
      'chrome.tabCapture is unavailable — check manifest permission "tabCapture"');
  }
  await ensureOffscreenDocument(['USER_MEDIA', 'DOM_PARSER']);

  let streamId;
  try {
    streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(id);
      });
    });
  } catch (e) {
    // Permission denied / no media in tab / not a user gesture
    return asrError('asr_permission_denied', e.message || 'tabCapture denied');
  }
  if (!streamId) {
    return asrError('asr_permission_denied', 'tabCapture returned no stream id');
  }

  const engine = await getEngineUrl();
  const settings = await getSettings();
  const started = await new Promise((resolve) => {
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_ASR_START',
      streamId,
      engineUrl: engine,
      language: settings.language || '',
    }, (resp) => {
      if (chrome.runtime.lastError) resolve(asrError('asr_offscreen_failed', chrome.runtime.lastError.message));
      else resolve(resp || asrError('asr_offscreen_failed', 'no response from offscreen document'));
    });
  });
  return started && started.ok ? { ok: true } : (started || asrError('asr_offscreen_failed', 'start failed'));
}

async function stopASR() {
  await ensureOffscreenDocument(['USER_MEDIA', 'DOM_PARSER']);
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_ASR_STOP' }, (resp) => {
      if (chrome.runtime.lastError) resolve(asrError('asr_offscreen_failed', chrome.runtime.lastError.message));
      else resolve(resp || { ok: true, stopped: false });
    });
  });
}

// Transcribe one PCM chunk and broadcast the result into content pages.
async function handleASRChunk(msg) {
  const engine = await getEngineUrl();
  try {
    const res = await fetch(`${engine}/api/v1/asr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: msg.audio, language: msg.language || '' }),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      const detail = data.detail || {};
      chrome.runtime.sendMessage({
        type: 'ASR_ERROR',
        code: detail.code || `asr_http_${res.status}`,
        message: detail.message || `ASR request failed (${res.status})`,
      }).catch(() => {});
      return;
    }
    // Empty transcripts (pure music / silence / VAD) are legitimately skipped.
    if (!data.text || !String(data.text).trim()) return;
    chrome.runtime.sendMessage({
      type: 'ASR_RESULT',
      text: data.text,
      seq: msg.seq,
      duration: data.duration_seconds,
      provider: data.provider,
      model: data.model,
    }).catch(() => {});
  } catch (e) {
    chrome.runtime.sendMessage({
      type: 'ASR_ERROR',
      code: 'asr_transport_error',
      message: String(e.message || e),
    }).catch(() => {});
  }
}

// ---- Message router ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      const engine = await getEngineUrl();

      if (msg.type === 'PING_ENGINE') {
        const res = await fetch(`${engine}/api/v1/health`, { signal: AbortSignal.timeout(3000) });
        const data = await res.json().catch(() => ({}));
        sendResponse({ ok: res.ok, tts_loaded: !!data.tts_loaded });

      } else if (msg.type === 'TRANSLATE') {
        // All translation goes through offscreen document
        const settings = await getSettings();
        const result = await translateViaOffscreen({
          text: msg.text,
          targetLang: msg.language || settings.language || 'te-IN',
          mode: msg.mode || settings.mode || 'auto',
          apiKey: msg.apiKey || settings.apiKey || '',
          engineUrl: engine,
        });
        // Broadcast translation errors to UI so the popup can display them
        if (!result.ok) {
          chrome.runtime.sendMessage({ type: 'TRANSLATION_ERROR', error: result.error }).catch(() => {});
        }
        sendResponse(result);

      } else if (msg.type === 'TTS_ONLY') {
        const settings = await getSettings();
        // Prefer the message-passed key (from sync_controller, which reads
        // chrome.storage.local), falling back to the storage read here.
        const apiKey = msg.apiKey || settings.apiKey || '';
        let tts;
        try {
          tts = await synthesizeSpeech(msg.text, msg.language, msg.backend, apiKey);
        } catch (e) {
          const m = String(e.message || e);
          // Only Sarvam auth failures should prompt for a key; local backends
          // never use one, and a 401/403 in a response body is not auth.
          if (msg.backend === 'sarvam' && (/^tts (401|403):/.test(m) || /invalid api key/i.test(m))) {
            chrome.runtime.sendMessage({
              type: 'AUTH_ERROR',
              error: 'Sarvam TTS authentication failed — check your API key in the popup.',
            }).catch(() => {});
          }
          throw e;
        }
        // Forward provider metadata so the extension can verify which engine
        // generated each audio segment (no silent provider substitution).
        // tts.mode is 'piper' | 'indic' | 'sarvam'; Sarvam's router sets
        // provider explicitly, local backends are identified by mode.
        const provider = tts.provider
          || (tts.mode === 'sarvam' ? 'sarvam' : tts.mode === 'indic' ? 'indic' : 'piper');
        sendResponse({
          ok: true,
          audio: tts.audio_base64,
          duration: tts.duration_seconds,
          provider,
          request_id: tts.request_id || null,
          language_code: tts.language_code || null,
        });

      } else if (msg.type === 'TTS_STREAM') {
        // Streaming TTS for Piper: forward stream to content script for playback
        // (service workers cannot play audio directly)
        const tab = await getActiveYoutubeTab();
        if (!tab) {
          sendResponse({ ok: false, error: { message: 'No YouTube tab found for audio playback' } });
          return;
        }
        
        try {
          const result = await synthesizeSpeechStream(msg.text, msg.language, tab.id);
          sendResponse(result);
        } catch (e) {
          console.error('[AakashVani] TTS_STREAM failed:', e);
          sendResponse({ ok: false, error: { message: e.message || 'TTS stream failed' } });
        }

      } else if (msg.type === 'ASR_ENABLE') {
        // Requires a user-gesture invocation (popup click) — activeTab gets
        // granted, and the tab shows the capture indicator.
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          sendResponse(asrError('asr_no_tab', 'no active tab'));
        } else {
          sendResponse(await startASR(tab.id));
        }

      } else if (msg.type === 'ASR_DISABLE') {
        sendResponse(await stopASR());

      } else if (msg.type === 'PREPARE_LANGUAGE') {
        warmLanguage(msg.language, msg.backend)
          .then((r) => sendResponse(r))
          .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));

      } else if (msg.type === 'ASR_CHUNK') {
        // Fire-and-forget: offscreen capture continues while transcription runs.
        handleASRChunk(msg).catch(() => {});
        sendResponse({ ok: true, accepted: true });

      } else if (msg.type === 'REGISTER_YOUTUBE_TAB') {
        // tabId comes from sender.tab.id (content script's tab)
        if (sender && sender.tab && sender.tab.id) {
          setYoutubeTabId(sender.tab.id);
        }
        sendResponse({ ok: true });

      } else if (msg.type === 'GET_METRICS_REPORT') {
        // Metrics live in the content script (it owns the SyncController).
        // Forward the request to the registered YouTube tab.
        const tab = await getActiveYoutubeTab();
        if (!tab || !tab.id) {
          sendResponse({ ok: false, error: 'no youtube tab' });
          return;
        }
        chrome.tabs.sendMessage(tab.id, { type: 'GET_METRICS_REPORT' }, (response) => {
          if (chrome.runtime.lastError) {
            sendResponse({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          sendResponse(response || { ok: false, error: 'no response from content script' });
        });

      } else {
        sendResponse({ ok: false, error: `unknown message type ${msg.type}` });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e.message || e) });
    }
  })();
  return true;
});

console.log('[AakashVani] service worker ready (offscreen translation + Piper TTS)');
