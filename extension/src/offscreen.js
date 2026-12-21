// AakashVani offscreen document — Chrome Translator API lives here (page context, not worker).
// Flow: service worker → EXECUTE_TRANSLATE → offscreen → Chrome Translator OR Sarvam backend → response.

const CHROME_LANG = {
  'te-IN': 'te', 'hi-IN': 'hi', 'kn-IN': 'kn', 'ta-IN': 'ta',
  'ml-IN': 'ml', 'mr-IN': 'mr', 'bn-IN': 'bn', 'gu-IN': 'gu', 'pa-IN': 'pa', 'en-IN': 'en',
};

// Structured translation error codes for reliable error classification
const ERR_LOCAL_UNAVAILABLE = 'LOCAL_TRANSLATOR_UNAVAILABLE';
const ERR_LOCAL_UNSUPPORTED = 'LOCAL_TRANSLATOR_UNSUPPORTED_LANGUAGE';
const ERR_LOCAL_INIT_FAILED = 'LOCAL_TRANSLATOR_INIT_FAILED';
const ERR_LOCAL_FAILED = 'LOCAL_TRANSLATOR_FAILED';
const ERR_CLOUD_AUTH = 'CLOUD_AUTH_FAILED';
const ERR_CLOUD_RATE = 'CLOUD_RATE_LIMITED';
const ERR_CLOUD_NETWORK = 'CLOUD_NETWORK_ERROR';
const ERR_CLOUD_SERVER = 'CLOUD_SERVER_ERROR';

function makeError(code, message) {
  return { code, message };
}

function classifyCloudError(err) {
  const msg = String(err.message || err);
  if (msg.includes('401') || msg.includes('403')) {
    return makeError(ERR_CLOUD_AUTH, 'Sarvam authentication failed — check your API key');
  }
  if (msg.includes('429')) {
    return makeError(ERR_CLOUD_RATE, 'Sarvam rate limit exceeded — try again later');
  }
  if (msg.includes('502') || msg.includes('unreachable') || msg.includes('network')) {
    return makeError(ERR_CLOUD_NETWORK, 'Sarvam service is temporarily unavailable');
  }
  return makeError(ERR_CLOUD_SERVER, `Translation service error: ${msg}`);
}

// Per-language translators, bounded (LRU-ish: oldest inserted evicted first).
// Keeps recently used languages hot so switching back is instant.
const _translators = new Map();
const TRANSLATOR_CACHE_MAX = 3;
let _apiChecked = false;
let _apiAvailable = false;
// When Chrome's model is still downloading, skip it for a while so every
// caption does not pay the timeout before using the local fallback.
let _chromeUnavailableUntil = 0;

function _detectTranslatorAPI() {
  if (_apiChecked) return _apiAvailable;
  _apiChecked = true;
  const hasTranslator = typeof window.Translator === 'function';
  const hasLegacy = window.translation && typeof window.translation.Translator === 'function';
  const hasAI = window.ai && typeof window.ai.translator === 'object';
  if (hasTranslator || hasLegacy || hasAI) {
    _apiAvailable = true;
    console.log('[AakashVani:offscreen] Translator API found');
    return true;
  }
  console.warn('[AakashVani:offscreen] Translator API not available in this context');
  return false;
}

function _getTranslatorAPI() {
  return window.Translator || (window.translation && window.translation.Translator) || (window.ai && window.ai.translator) || null;
}

// Chrome's on-device model can be "downloadable" and `create()` may block for
// minutes while it downloads. Fail fast so the caller can use the local
// IndicTrans2 fallback instead of hanging the caption pipeline.
function _withTimeout(promise, ms, code, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(makeError(code, message)), ms)),
  ]);
}

async function _getTranslator(targetLang) {
  const code = CHROME_LANG[targetLang];
  if (!code) throw makeError(ERR_LOCAL_UNSUPPORTED, `Unsupported target language: ${targetLang}`);
  const cached = _translators.get(code);
  if (cached) {
    // Refresh recency for the simple LRU eviction below.
    _translators.delete(code);
    _translators.set(code, cached);
    return cached;
  }
  if (Date.now() < _chromeUnavailableUntil) {
    throw makeError(ERR_LOCAL_UNAVAILABLE, `Chrome Translator model for en→${code} is still downloading`);
  }

  const TranslatorAPI = _getTranslatorAPI();
  if (!TranslatorAPI) throw makeError(ERR_LOCAL_UNAVAILABLE, 'CHROME_TRANSLATOR_MISSING');

  let availability;
  try {
    availability = await TranslatorAPI.availability({ sourceLanguage: 'en', targetLanguage: code });
  } catch (e) {
    // Sticky: don't re-pay the failing probe on every caption segment.
    _chromeUnavailableUntil = Date.now() + 5 * 60 * 1000;
    const msg = String(e.message || e);
    if (msg.includes('No available adapters') || msg.includes('unavailable')) {
      throw makeError(ERR_LOCAL_UNAVAILABLE, msg);
    }
    throw makeError(ERR_LOCAL_INIT_FAILED, msg);
  }
  console.log(`[AakashVani:offscreen] availability (en→${code}): ${availability}`);

  // Only 'available' models are instant. 'downloadable'/'downloading' would
  // trigger a multi-second (or endless) create() + download on the critical
  // path of every caption; treat anything not ready as unavailable and fall
  // back to the local model. Probe again after the cooldown expires.
  if (availability !== 'available') {
    _chromeUnavailableUntil = Date.now() + 5 * 60 * 1000;
    throw makeError(ERR_LOCAL_UNAVAILABLE, `Chrome Translator en→${code} not ready (${availability})`);
  }

  let translator;
  try {
    if (typeof TranslatorAPI.create === 'function') {
      translator = await _withTimeout(
        TranslatorAPI.create({ sourceLanguage: 'en', targetLanguage: code }),
        3000, ERR_LOCAL_UNAVAILABLE,
        `Chrome Translator model for en→${code} is not ready (download in progress)`,
      );
    } else if (typeof TranslatorAPI.createTranslator === 'function') {
      translator = await _withTimeout(
        TranslatorAPI.createTranslator({ sourceLanguage: 'en', targetLanguage: code }),
        3000, ERR_LOCAL_UNAVAILABLE,
        `Chrome Translator model for en→${code} is not ready (download in progress)`,
      );
    } else {
      throw makeError(ERR_LOCAL_INIT_FAILED, 'Translator API has no create() factory');
    }
  } catch (e) {
    // Sticky for all init failures: a broken/downloading Chrome model must not
    // be re-probed on every caption segment.
    _chromeUnavailableUntil = Date.now() + 5 * 60 * 1000;
    if (e.code) throw e;
    throw makeError(ERR_LOCAL_INIT_FAILED, `Translator initialization failed: ${e.message || e}`);
  }
  _translators.set(code, translator);
  if (_translators.size > TRANSLATOR_CACHE_MAX) {
    const oldest = _translators.keys().next().value;
    _translators.delete(oldest);
  }
  return translator;
}

async function translateWithChrome(text, targetLang) {
  if (!_detectTranslatorAPI()) throw makeError(ERR_LOCAL_UNAVAILABLE, 'Chrome Translator API is not available in this browser');
  try {
    const translator = await _getTranslator(targetLang);
    return await translator.translate(text);
  } catch (e) {
    if (e.code) throw e;
    const msg = String(e.message || e);
    if (msg.includes('Unsupported target language') || msg.includes('unsupported')) {
      throw makeError(ERR_LOCAL_UNSUPPORTED, `Chrome Translator does not support this language pair (en → ${targetLang})`);
    }
    if (msg.includes('No available adapters') || msg.includes('unavailable')) {
      throw makeError(ERR_LOCAL_UNAVAILABLE, 'Chrome Translator adapter is not available for this language pair');
    }
    if (msg.includes('CHROME_TRANSLATOR_MISSING') || msg.includes('no create() factory')) {
      throw makeError(ERR_LOCAL_INIT_FAILED, 'Chrome Translator could not be initialized');
    }
    throw makeError(ERR_LOCAL_FAILED, `Chrome translation failed: ${msg}`);
  }
}

async function fetchCloudTranslation(text, targetLang, apiKey, engineUrl) {
  const fallbackApiUrl = engineUrl || 'http://127.0.0.1:8000';
  const body = { text, target_lang: targetLang || 'te-IN', source_lang: 'en-IN', mode: 'cloud' };
  if (apiKey) body.sarvam_api_key = apiKey;
  const res = await fetch(`${fallbackApiUrl}/api/v1/translate`, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw classifyCloudError(new Error(`Sarvam ${res.status}: ${txt.slice(0, 160)}`));
  }
  const data = await res.json();
  if (data.detail && !data.translated_text) throw classifyCloudError(new Error(data.detail));
  return data.translated_text || data.translation || data.text || '';
}

// Backward-compat alias
const translateWithSarvam = fetchCloudTranslation;

// Local English→Indic translation (IndicTrans2 int8 on the backend). Used as a
// fallback when Chrome's on-device model is unavailable or still downloading.
async function fetchLocalTranslation(text, targetLang, engineUrl) {
  const base = engineUrl || 'http://127.0.0.1:8000';
  const res = await fetch(`${base}/api/v1/translate/local`, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, target_lang: targetLang || 'te-IN' }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`local translate ${res.status}: ${txt.slice(0, 160)}`);
  }
  const data = await res.json();
  return data.translated_text || '';
}

// ---- Message listener ----
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Proactive warm-up for a language switch: create/refresh the translator
  // now so the first caption in the new language doesn't pay the cold start.
  if (msg.type === 'PREPARE_TRANSLATOR') {
    (async () => {
      try {
        await _getTranslator(msg.language);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) ? e.message : String(e) });
      }
    })();
    return true;
  }

  if (msg.type !== 'EXECUTE_TRANSLATE') return false;

  (async () => {
    const { text, targetLang, mode, apiKey, engineUrl } = msg.payload;
    const fallbackApiUrl = engineUrl || 'http://127.0.0.1:8000';

    // Edge / Local mode: Chrome Translator, then the local IndicTrans2 backend.
    // Never fall back to Sarvam or any cloud provider.
    if (mode === 'off') { sendResponse({ok:false,error:{code:'DISABLED'}}); return; }
    if (mode === 'edge' || (mode !== 'cloud' && msg.payload.cloudFallback !== true)) {
      try {
        const translated = await translateWithChrome(text, targetLang);
        sendResponse({ ok: true, translated, source: 'chrome' });
      } catch (chromeErr) {
        try {
          const translated = await fetchLocalTranslation(text, targetLang, fallbackApiUrl);
          sendResponse({ ok: true, translated, source: 'local' });
        } catch (localErr) {
          const err = chromeErr.code ? chromeErr : makeError(ERR_LOCAL_FAILED, String(chromeErr.message || chromeErr));
          sendResponse({ ok: false, error: err });
        }
      }
      return;
    }

    // Cloud mode: Chrome first, Sarvam, then local as a last resort.
    if (mode === 'cloud') {
      try {
        const translated = await translateWithChrome(text, targetLang);
        sendResponse({ ok: true, translated, source: 'chrome' });
      } catch (chromeErr) {
        try {
          const translated = await fetchCloudTranslation(text, targetLang, apiKey, fallbackApiUrl);
          sendResponse({ ok: true, translated, source: 'sarvam' });
        } catch (sarvamErr) {
          try {
            const translated = await fetchLocalTranslation(text, targetLang, fallbackApiUrl);
            sendResponse({ ok: true, translated, source: 'local' });
          } catch (localErr) {
            const err = sarvamErr.code ? sarvamErr : classifyCloudError(sarvamErr);
            sendResponse({ ok: false, error: err });
          }
        }
      }
      return;
    }

    // Auto mode: Chrome first, local IndicTrans2, then Sarvam (if a key exists).
    try {
      const translated = await translateWithChrome(text, targetLang);
      sendResponse({ ok: true, translated, source: 'chrome' });
    } catch (chromeErr) {
      try {
        const translated = await fetchLocalTranslation(text, targetLang, fallbackApiUrl);
        sendResponse({ ok: true, translated, source: 'local' });
      } catch (localErr) {
        try {
          const translated = await fetchCloudTranslation(text, targetLang, apiKey, fallbackApiUrl);
          console.log('[AakashVani:offscreen] Cloud fallback succeeded');
          sendResponse({ ok: true, translated, source: 'sarvam-fallback' });
        } catch (fallbackErr) {
          const err = fallbackErr.code ? fallbackErr : classifyCloudError(fallbackErr);
          sendResponse({ ok: false, error: err });
        }
      }
    }
  })();

  return true; // keep channel open for async response
});
