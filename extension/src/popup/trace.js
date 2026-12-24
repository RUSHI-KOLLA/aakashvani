// Temporary bounded diagnostics for real-playback debugging.
// Keeps a fixed-size in-memory ring buffer of pipeline events. Console output
// is opt-in (localStorage.AV_TRACE === '1') so normal sessions stay quiet.
// Never records audio payloads, API keys, or credentials.
(() => {
  const LIMIT = 800;
  const events = [];
  let seq = 0;

  function enabled() {
    try { return localStorage.getItem('AV_TRACE') === '1'; } catch (_) { return false; }
  }

  function trace(stage, data = {}) {
    const ev = { seq: ++seq, ms: Math.round(performance.now()), wall: Date.now(), stage, ...data };
    events.push(ev);
    if (events.length > LIMIT) events.splice(0, events.length - LIMIT);
    if (enabled()) {
      try { console.log('[AVTRACE] ' + JSON.stringify(ev)); } catch (_) {}
    }
    return ev;
  }

  trace.dump = (n = LIMIT) => events.slice(-n);
  trace.clear = () => { events.length = 0; };
  trace.enabled = enabled;
  window.AV_trace = trace;
  window.AV_traceSafe = (stage, data) => { try { trace(stage, data); } catch (_) {} };
})();
