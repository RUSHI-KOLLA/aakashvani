// AakashVani Contextual Translator — Minimal safe English contextual disambiguation.
// No HTTP, no window.Translator, no prompt concatenation, no global substitutions.
// Synchronous API only. Transport is owned by the caller.

class ContextualTranslator {
  #contexts = new Map();
  #currentKey = null;

  // Key: "tabId|videoKey|sourceLang|targetLang"
  // Value: { turns: [{speakerId, raw, translated}], updated: timestamp }

  // Set the current context (tab, video, sourceLang, targetLang)
  setContext(tab, video, src, lang) {
    const key = `${tab}|${video}|${src}|${lang}`;
    if (this.#currentKey !== key) {
      this.#currentKey = key;
      if (!this.#contexts.has(key)) {
        this.#contexts.set(key, { turns: [], updated: Date.now() });
      }
      // Bound total contexts
      if (this.#contexts.size > 10) {
        const oldest = this.#contexts.keys().next().value;
        this.#contexts.delete(oldest);
      }
    }
    return this.#contexts.get(key);
  }

  // Clear current context
  clearContext() {
    if (this.#currentKey) {
      this.#contexts.delete(this.#currentKey);
      this.#currentKey = null;
    }
  }

  // Clear all contexts
  clearAllContexts() {
    this.#contexts.clear();
    this.#currentKey = null;
  }

  // Add a finalized turn to the current context
  addTurn(speakerId, raw, translated) {
    if (!this.#currentKey) return;
    const ctx = this.#contexts.get(this.#currentKey);
    if (!ctx) return;

    ctx.turns.push({ speakerId, raw, translated });
    if (ctx.turns.length > 3) ctx.turns.shift(); // keep at most 3
    ctx.updated = Date.now();
  }

  // Prepare text for translation with minimal safe English disambiguation.
  // Returns a STRING to translate. Does NOT concatenate prior turns to be spoken again.
  // Handles: standalone "Right." as agreement after yes/no question vs direction,
  // Yes/No short replies. No invented facts.
  prepare(text, speakerId) {
    const ctx = this.#currentKey ? this.#contexts.get(this.#currentKey) : null;
    if (!ctx || ctx.turns.length === 0) return text;

    const t = text.trim();
    const lower = t.toLowerCase();

    // Only disambiguate very short, ambiguous replies
    if (t.length > 20 || t.endsWith('?')) return text;

    // Get the most recent turn from the OTHER speaker (the question/prompt)
    let lastOther = null;
    for (let i = ctx.turns.length - 1; i >= 0; i--) {
      if (ctx.turns[i].speakerId !== speakerId) {
        lastOther = ctx.turns[i];
        break;
      }
    }
    if (!lastOther) return text;

    const otherRaw = lastOther.raw.trim().toLowerCase();
    if (/\b(which way|which direction|left or right)\b/.test(otherRaw) &&
        otherRaw.endsWith('?') && /^(left|right)\.?$/.test(lower)) {
      return lower.startsWith('right') ? 'To the right.' : 'To the left.';
    }
    if (/\b(left|turn|corner|direction|which way|go right)\b/.test(otherRaw)) return text;
    if (otherRaw === 'really?' && /^right\.?$/.test(lower)) return 'Yes.';

    // Yes/No question detection (simple heuristic)
    const isYesNoQuestion =
      otherRaw.includes('?') &&
      (otherRaw.startsWith('do ') || otherRaw.startsWith('did ') ||
       otherRaw.startsWith('is ') || otherRaw.startsWith('are ') ||
       otherRaw.startsWith('can ') || otherRaw.startsWith('could ') ||
       otherRaw.startsWith('would ') || otherRaw.startsWith('will ') ||
       otherRaw.startsWith('have ') || otherRaw.startsWith('has ') ||
       otherRaw.startsWith('am ') || otherRaw.startsWith('should ') ||
       otherRaw.endsWith(' right?') || otherRaw.endsWith(' okay?'));

    // Minimal disambiguation for standalone "Right." / "Right?"
    if ((lower === 'right.' || lower === 'right') && isYesNoQuestion) {
      return 'Yes.'; // agreement, not direction
    }

    // Minimal disambiguation for standalone "Yes." / "No." / "Yeah." / "Nope."
    if ((lower === 'yes.' || lower === 'yes?' || lower === 'yes' ||
         lower === 'yeah.' || lower === 'yeah?' || lower === 'yeah' ||
         lower === 'yep.' || lower === 'yep?' || lower === 'yep') && isYesNoQuestion) {
      return 'Yes.';
    }
    if ((lower === 'no.' || lower === 'no?' || lower === 'no' ||
         lower === 'nope.' || lower === 'nope?' || lower === 'nope') && isYesNoQuestion) {
      return 'No.';
    }

    return text;
  }

  // Cache key suffix including context hash and provider placeholder
  // Provider is not known here (transport-owned), so we use a stable placeholder.
  // Context hash uses up to 2 recent turns from current context only.
  getCacheKeySuffix(lang) {
    const ctx = this.#currentKey ? this.#contexts.get(this.#currentKey) : null;
    if (!ctx || ctx.turns.length === 0) return 'local';

    const recent = ctx.turns.slice(-2);
    let h = 0;
    for (const turn of recent) {
      const s = `${turn.speakerId}:${turn.raw}`;
      for (let i = 0; i < s.length; i++) {
        h = ((h << 5) - h + s.charCodeAt(i)) | 0;
      }
    }
    return `local|ctx:${(h >>> 0).toString(36)}`;
  }

  // For observability / tests
  getStats() {
    const ctx = this.#currentKey ? this.#contexts.get(this.#currentKey) : null;
    return {
      currentKey: this.#currentKey,
      contextTurns: ctx?.turns.length || 0,
      totalContexts: this.#contexts.size,
    };
  }
}

// Export for browser (window) and Node (tests)
if (typeof window !== 'undefined') {
  window.ContextualTranslator = ContextualTranslator;
}

if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
  module.exports = { ContextualTranslator };
}
