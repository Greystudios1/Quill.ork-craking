// ==UserScript==
// @name         Quill Unlock Clipboard + Auto Copy Question + Auto Submit
// @namespace    https://quill.org/
// @version      1.2.0
// @description  Unlock copy/paste, auto-copy full current question details, and auto-submit/advance after paste on Quill.
// @author       Greystudios
// @match        *://*.quill.org/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // Runtime state shared across unlock/copy/submit flows.
  const state = {
    questionsByUid: new Map(),
    currentQuestionUid: null,
    copiedQuestionUids: new Set(),
    copiedPayloadHashes: new Set(),
    pendingAdvanceQuestionUid: null,
    lastAdvanceAt: 0,
    lastSubmitAt: 0,
    session404Seen: false,
    lastDomFallbackAt: 0,
    latestDomPromptText: '',
    copyButtonEl: null,
  };

  // Heuristics for first/second Quill action buttons.
  const SUBMIT_TEXT = /(submit|check answer|check|done)/i;
  const ADVANCE_TEXT = /(continue|next|try another|got it|keep going|submit)/i;

  // Heuristics for locating visible prompt/cue/instruction text in DOM fallback mode.
  const PROMPT_SELECTOR_CANDIDATES = [
    '[data-testid*="prompt" i]',
    '[class*="prompt" i]',
    '[class*="sentence" i]',
    '[class*="question" i]',
    'main p',
    'main h1',
    'main h2',
    'main div',
  ];

  function log(...args) {
    console.log('[Quill Unlock+Copy+Submit]', ...args);
  }

  // Converts rich HTML text into plain text with stable line breaks.
  function stripHtml(input) {
    if (typeof input !== 'string') return '';
    const normalized = input
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*\/p\s*>/gi, '\n')
      .replace(/<\s*p\b[^>]*>/gi, '');
    const node = document.createElement('div');
    node.innerHTML = normalized;
    return (node.textContent || node.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  }

  // Builds the requested clipboard payload order.
  function formatQuestionPayload(question) {
    const prompt = stripHtml(question?.prompt || '');
    const cues = Array.isArray(question?.cues) ? question.cues.map(stripHtml).filter(Boolean) : [];
    const cuesLabel = stripHtml(question?.cuesLabel || question?.cues_label || '');
    const instructions = stripHtml(question?.instructions || '');

    const parts = [];
    if (prompt) parts.push(prompt);
    if (cues.length) parts.push(cues.join('\n'));
    if (cuesLabel) parts.push(cuesLabel);
    if (instructions) parts.push(instructions);
    return parts.join('\n\n').trim();
  }

  // Lightweight deterministic hash for de-duping fallback copies.
  function hashText(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return String(h >>> 0);
  }

  // Writes clipboard text with API first, then legacy fallback.
  async function copyText(text) {
    if (!text) return false;

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}

    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.documentElement.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) {
      return false;
    }
  }

  function isQuillQuestionsPayload(data) {
    return data && typeof data === 'object' && !Array.isArray(data)
      && Object.values(data).some((v) => v && typeof v === 'object' && 'prompt' in v);
  }

  function isSessionPayload(data) {
    return data && typeof data === 'object' && data.currentQuestion && typeof data.currentQuestion === 'object';
  }

  function currentQuestionUidFrom(sessionLike) {
    return sessionLike?.currentQuestion?.question || sessionLike?.currentQuestion?.question_uid || null;
  }

  function currentQuestionAttempted(sessionLike) {
    const attempts = sessionLike?.currentQuestion?.attempts;
    return Array.isArray(attempts) && attempts.length > 0;
  }

  // Stores questions from /questions.json and retries copy when possible.
  function ingestQuestionsPayload(data) {
    if (!isQuillQuestionsPayload(data)) return;
    for (const [uid, q] of Object.entries(data)) {
      if (q && typeof q === 'object') state.questionsByUid.set(uid, q);
    }
    void maybeCopyCurrentQuestion();
  }

  // Resets per-question transient state when the UID changes.
  function resetForNewQuestion(nextUid) {
    if (!nextUid || nextUid === state.currentQuestionUid) return;
    state.currentQuestionUid = nextUid;
    state.pendingAdvanceQuestionUid = null;
    state.lastAdvanceAt = 0;
    state.lastSubmitAt = 0;
    void maybeCopyCurrentQuestion();
    log('Now on question', nextUid);
  }

  // Handles session snapshots from GET responses or PUT bodies.
  function ingestSessionSnapshot(sessionLike) {
    if (!isSessionPayload(sessionLike)) return;

    const qUid = currentQuestionUidFrom(sessionLike);
    if (qUid) resetForNewQuestion(qUid);

    if (
      state.pendingAdvanceQuestionUid
      && qUid === state.pendingAdvanceQuestionUid
      && currentQuestionAttempted(sessionLike)
    ) {
      void tryAdvanceButton();
    }
  }

  // Fallback: extract currently visible prompt/cues from DOM if session endpoint fails.
  function extractDomQuestionPayload() {
    const candidates = [];
    for (const selector of PROMPT_SELECTOR_CANDIDATES) {
      for (const el of document.querySelectorAll(selector)) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        if (!text.includes('___') && !/\?$/.test(text) && text.length < 25) continue;
        candidates.push(text);
      }
      if (candidates.length) break;
    }

    const prompt = candidates.find((t) => t.includes('___')) || candidates[0] || '';
    if (!prompt) return '';

    const cueCandidates = Array.from(document.querySelectorAll('button, [role="button"], li, label, span'))
      .map((el) => (el.textContent || '').trim())
      .filter((t) => t && t.length <= 40 && !/[.?!]{2,}/.test(t));

    const cues = [];
    for (const text of cueCandidates) {
      if (!cues.includes(text)) cues.push(text);
      if (cues.length >= 8) break;
    }

    const parts = [prompt];
    if (cues.length) parts.push(cues.join('\n'));
    return parts.join('\n\n').trim();
  }

  // Copies by current question UID if known.
  async function maybeCopyCurrentQuestion() {
    const uid = state.currentQuestionUid;
    if (!uid || state.copiedQuestionUids.has(uid)) return;

    const q = state.questionsByUid.get(uid);
    if (!q) return;

    const payload = formatQuestionPayload(q);
    if (!payload) return;

    const copied = await copyText(payload);
    if (copied) {
      state.copiedQuestionUids.add(uid);
      state.latestDomPromptText = stripHtml(q.prompt || '');
      log('Copied question payload for', uid);
    } else {
      log('Copy blocked by browser policy for', uid, '- use on-page copy button or Alt+C');
    }
  }

  // Fallback copy path when session-based UID detection is unavailable (e.g., 404).
  async function maybeCopyFromDomFallback() {
    const now = Date.now();
    if (now - state.lastDomFallbackAt < 400) return;
    state.lastDomFallbackAt = now;

    const payload = extractDomQuestionPayload();
    if (!payload) return;

    const hash = hashText(payload);
    if (state.copiedPayloadHashes.has(hash)) return;

    const copied = await copyText(payload);
    if (copied) {
      state.copiedPayloadHashes.add(hash);
      state.latestDomPromptText = payload.split('\n')[0] || payload;
      log('Copied DOM fallback payload');
    }
  }

  function parseJsonSafely(text) {
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }

  function tryInferUidFromCmsUrl(url) {
    const m = /https:\/\/cms\.quill\.org\/questions\/([^/]+)\/responses(?:\?|$)/.exec(url || '');
    if (!m) return null;
    return decodeURIComponent(m[1]);
  }

  // Observes response payloads and status for question/session inference.
  function inspectResponse(url, data, status) {
    if (!url) return;

    if (/\/activities\/[^/]+\/questions\.json(\?|$)/.test(url)) {
      ingestQuestionsPayload(data);
      return;
    }

    if (/\/active_activity_sessions\/[^/]+\.json(\?|$)/.test(url)) {
      if (status === 404) {
        state.session404Seen = true;
        log('Session endpoint returned 404; enabling DOM/CMS fallback detection.');
        void maybeCopyFromDomFallback();
        return;
      }
      if (data) ingestSessionSnapshot(data);
      return;
    }

    const cmsUid = tryInferUidFromCmsUrl(url);
    if (cmsUid) {
      // If session is unavailable, infer active question from CMS preload request.
      if (state.session404Seen) {
        resetForNewQuestion(cmsUid);
      }
      return;
    }
  }

  // Reads session snapshots from outgoing PUT request bodies.
  function inspectSessionRequest(url, body) {
    if (!url || !/\/active_activity_sessions\/[^/]+\.json(\?|$)/.test(url) || !body) return;

    const payload = typeof body === 'string' ? parseJsonSafely(body) : body;
    if (!payload || typeof payload !== 'object') return;

    const snapshot = payload.active_activity_session || payload;
    if (isSessionPayload(snapshot)) {
      ingestSessionSnapshot(snapshot);
    }
  }

  // Intercepts fetch traffic for request and response inspection.
  function patchFetch() {
    const nativeFetch = window.fetch;
    if (!nativeFetch) return;

    window.fetch = async function (...args) {
      try {
        const req = args[0];
        const init = args[1] || {};
        const url = typeof req === 'string' ? req : req?.url;
        const body = init.body ?? req?.body;
        inspectSessionRequest(url, body);
      } catch (_) {}

      const response = await nativeFetch.apply(this, args);
      try {
        const req = args[0];
        const url = typeof req === 'string' ? req : req?.url;
        const clone = response.clone();
        const text = await clone.text();
        const data = parseJsonSafely(text);
        inspectResponse(url || response.url, data, response.status);
      } catch (_) {}
      return response;
    };
  }

  // Intercepts XHR traffic for request and response inspection.
  function patchXhr() {
    const open = XMLHttpRequest.prototype.open;
    const send = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__qsUrl = url;
      return open.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (body) {
      try {
        inspectSessionRequest(this.__qsUrl, body);
      } catch (_) {}

      this.addEventListener('load', function () {
        try {
          const data = parseJsonSafely(this.responseText);
          inspectResponse(this.__qsUrl || this.responseURL, data, this.status);
        } catch (_) {}
      });

      return send.call(this, body);
    };
  }

  // Clears inline copy/paste blockers and restores selection.
  function unlockInlineHandlers(root = document) {
    const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of nodes) {
      el.oncopy = null;
      el.oncut = null;
      el.onpaste = null;
      el.oncontextmenu = null;
      el.onselectstart = null;
      if (el.style) {
        el.style.setProperty('user-select', 'text', 'important');
        el.style.setProperty('-webkit-user-select', 'text', 'important');
      }
    }
  }

  // Blocks blocker-listeners without killing standard input behavior.
  function allowClipboardEvents(event) {
    const type = event.type;
    if (/^(copy|cut|contextmenu|selectstart)$/.test(type)) {
      event.stopImmediatePropagation();
      return;
    }

    if (/^(keydown|keyup)$/.test(type)) {
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = (event.key || '').toLowerCase();
      if (!['c', 'v', 'x'].includes(key)) return;
      event.stopImmediatePropagation();
    }
  }

  function isSuspiciousClipboardBlocker(type, listener) {
    if (typeof type !== 'string' || typeof listener !== 'function') return false;
    if (!/^(copy|cut|paste|contextmenu|selectstart|keydown|keyup)$/.test(type)) return false;
    const source = Function.prototype.toString.call(listener);
    return /preventDefault\s*\(|return\s+false|stopImmediatePropagation\s*\(/.test(source);
  }

  // Prevents registration of likely blocker listeners.
  function patchAddEventListener() {
    const nativeAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (isSuspiciousClipboardBlocker(type, listener)) {
        return nativeAdd.call(this, type, function () {}, options);
      }
      return nativeAdd.call(this, type, listener, options);
    };
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if ((el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return true;
    return false;
  }

  function visible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function buttonText(el) {
    return (el.innerText || el.textContent || el.value || '').trim();
  }

  function findActionButtons() {
    const selectors = 'button, [role="button"], input[type="button"], input[type="submit"]';
    const candidates = Array.from(document.querySelectorAll(selectors));
    const enabledVisible = candidates.filter((el) => !isDisabled(el) && visible(el));

    const submitLike = enabledVisible.filter((el) => SUBMIT_TEXT.test(buttonText(el)));
    const advanceLike = enabledVisible.filter((el) => ADVANCE_TEXT.test(buttonText(el)));

    return { submitLike, advanceLike };
  }

  function clickBest(candidates) {
    for (const button of candidates) {
      try {
        button.click();
        return true;
      } catch (_) {}
    }
    return false;
  }

  async function tryAdvanceButton() {
    const now = Date.now();
    if (now - state.lastAdvanceAt < 500) return false;

    const { advanceLike } = findActionButtons();
    const clicked = clickBest(advanceLike);
    if (clicked) {
      state.lastAdvanceAt = now;
      log('Clicked continue/next for', state.currentQuestionUid);
    }
    return clicked;
  }

  function nearestFormSubmit() {
    const active = document.activeElement;
    const form = active?.closest ? active.closest('form') : null;
    if (!form) return false;

    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
      return true;
    }

    const { submitLike } = findActionButtons();
    return clickBest(submitLike);
  }

  async function retrySubmitForPaste() {
    const startedAt = Date.now();
    const timeoutMs = 4000;
    const minIntervalMs = 160;

    while (Date.now() - startedAt < timeoutMs) {
      const now = Date.now();
      if (now - state.lastSubmitAt >= minIntervalMs) {
        const didSubmit = nearestFormSubmit() || clickBest(findActionButtons().submitLike);
        if (didSubmit) {
          state.lastSubmitAt = now;
          if (state.currentQuestionUid) state.pendingAdvanceQuestionUid = state.currentQuestionUid;
          log('Submitted after paste for', state.currentQuestionUid || 'unknown-question');
          return true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }

    log('Submit-after-paste timed out');
    return false;
  }

  function onPasteCapture() {
    void retrySubmitForPaste();
  }

  // Adds a manual copy button so clipboard writes happen from a guaranteed user gesture.
  function ensureCopyButton() {
    if (state.copyButtonEl && document.contains(state.copyButtonEl)) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Copy Quill Question';
    btn.style.position = 'fixed';
    btn.style.right = '12px';
    btn.style.bottom = '12px';
    btn.style.zIndex = '2147483647';
    btn.style.padding = '8px 12px';
    btn.style.fontSize = '12px';
    btn.style.border = '1px solid #2b6cb0';
    btn.style.borderRadius = '8px';
    btn.style.background = '#2b6cb0';
    btn.style.color = '#fff';
    btn.style.cursor = 'pointer';
    btn.style.opacity = '0.92';

    btn.addEventListener('click', async () => {
      await maybeCopyCurrentQuestion();
      if (!state.currentQuestionUid) {
        await maybeCopyFromDomFallback();
      }
    });

    document.documentElement.appendChild(btn);
    state.copyButtonEl = btn;
  }

  // Alt+C hotkey fallback for clipboard copy gesture.
  async function onHotkeyCopy(event) {
    if (!event.altKey) return;
    const key = (event.key || '').toLowerCase();
    if (key !== 'c') return;
    await maybeCopyCurrentQuestion();
    if (!state.currentQuestionUid) {
      await maybeCopyFromDomFallback();
    }
  }

  function boot() {
    patchFetch();
    patchXhr();
    patchAddEventListener();

    ['copy', 'cut', 'paste', 'keydown', 'keyup', 'contextmenu', 'selectstart'].forEach((type) => {
      window.addEventListener(type, allowClipboardEvents, true);
    });
    window.addEventListener('paste', onPasteCapture, true);
    window.addEventListener('keydown', onHotkeyCopy, true);

    const runUnlock = () => {
      unlockInlineHandlers(document);
      ensureCopyButton();
      if (state.session404Seen) {
        void maybeCopyFromDomFallback();
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', runUnlock, { once: true });
    } else {
      runUnlock();
    }

    const observer = new MutationObserver(() => {
      unlockInlineHandlers(document);
      ensureCopyButton();

      if (state.pendingAdvanceQuestionUid && state.pendingAdvanceQuestionUid === state.currentQuestionUid) {
        void tryAdvanceButton();
      }

      if (state.session404Seen) {
        void maybeCopyFromDomFallback();
      }
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
    log('Initialized');
  }

  boot();
})();
