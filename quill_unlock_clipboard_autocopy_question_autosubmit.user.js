// ==UserScript==
// @name         Quill Unlock Clipboard + Auto Copy Question + Auto Submit
// @namespace    https://quill.org/
// @version      1.1.1
// @description  Unlock copy/paste, auto-copy full current question details, and auto-submit/advance after paste on Quill.
// @author       Greystudios
// @match        *://*.quill.org/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // Runtime state used across API interception, copy flow, and submit/advance flow.
  const state = {
    questionsByUid: new Map(),
    currentQuestionUid: null,
    copiedQuestionUids: new Set(),
    pendingAdvanceQuestionUid: null,
    lastAdvanceAt: 0,
    lastSubmitAt: 0,
  };

  // Text heuristics for Quill's first action (grade/check) button.
  const SUBMIT_TEXT = /(submit|check answer|check|done)/i;
  // Text heuristics for Quill's second action (continue/next) button.
  const ADVANCE_TEXT = /(continue|next|try another|got it|keep going|submit)/i;

  // Namespaced logger so DevTools output is easy to filter.
  function log(...args) {
    console.log('[Quill Unlock+Copy+Submit]', ...args);
  }

  // Converts rich HTML prompt text into plain, readable lines.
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

  // Builds the exact clipboard payload order requested by the user.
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

  // Copies text with modern clipboard API first, then execCommand fallback.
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

  // Detects the /questions.json response map (uid -> question object).
  function isQuillQuestionsPayload(data) {
    return data && typeof data === 'object' && !Array.isArray(data)
      && Object.values(data).some((v) => v && typeof v === 'object' && 'prompt' in v);
  }

  // Detects active_activity_session-like snapshots with currentQuestion.
  function isSessionPayload(data) {
    return data && typeof data === 'object' && data.currentQuestion && typeof data.currentQuestion === 'object';
  }

  // Extracts current question UID from multiple possible key names.
  function currentQuestionUidFrom(sessionLike) {
    return sessionLike?.currentQuestion?.question || sessionLike?.currentQuestion?.question_uid || null;
  }

  // True when the first submit has been recorded for current question.
  function currentQuestionAttempted(sessionLike) {
    const attempts = sessionLike?.currentQuestion?.attempts;
    return Array.isArray(attempts) && attempts.length > 0;
  }

  // Stores the question bank and tries copying once current UID is known.
  function ingestQuestionsPayload(data) {
    if (!isQuillQuestionsPayload(data)) return;
    for (const [uid, q] of Object.entries(data)) {
      if (q && typeof q === 'object') state.questionsByUid.set(uid, q);
    }
    void maybeCopyCurrentQuestion();
  }

  // Resets per-question timers/state each time Quill advances question UID.
  function resetForNewQuestion(nextUid) {
    if (!nextUid || nextUid === state.currentQuestionUid) return;
    state.currentQuestionUid = nextUid;
    state.pendingAdvanceQuestionUid = null;
    state.lastAdvanceAt = 0;
    state.lastSubmitAt = 0;
    void maybeCopyCurrentQuestion();
    log('Now on question', nextUid);
  }

  // Handles session snapshots from both GET responses and PUT request bodies.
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

  // Copies current question details once per UID (no duplicate copies).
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
      log('Copied question payload for', uid);
    } else {
      log('Failed to copy payload for', uid);
    }
  }

  // Safe JSON parse helper for intercepted network traffic.
  function parseJsonSafely(text) {
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }

  // Routes intercepted response payloads to question/session handlers.
  function inspectResponse(url, data) {
    if (!url || !data) return;
    if (/\/activities\/[^/]+\/questions\.json(\?|$)/.test(url)) {
      ingestQuestionsPayload(data);
      return;
    }
    if (/\/active_activity_sessions\/[^/]+\.json(\?|$)/.test(url)) {
      ingestSessionSnapshot(data);
    }
  }

  // Reads active session snapshots from request bodies (important for 204 PUTs).
  function inspectSessionRequest(url, body) {
    if (!url || !/\/active_activity_sessions\/[^/]+\.json(\?|$)/.test(url) || !body) return;

    const payload = typeof body === 'string' ? parseJsonSafely(body) : body;
    if (!payload || typeof payload !== 'object') return;

    const snapshot = payload.active_activity_session || payload;
    if (isSessionPayload(snapshot)) {
      ingestSessionSnapshot(snapshot);
    }
  }

  // Monkey-patches fetch so we can observe request/response payloads.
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
        inspectResponse(url || response.url, data);
      } catch (_) {}
      return response;
    };
  }

  // Monkey-patches XHR for older/request-library paths used by the app.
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
          inspectResponse(this.__qsUrl || this.responseURL, data);
        } catch (_) {}
      });

      return send.call(this, body);
    };
  }

  // Removes inline clipboard blockers and restores text selection styles.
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

  // Blocks blocker-listeners for clipboard-related actions without killing input behavior.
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

  // Heuristic: identifies listener functions that likely suppress clipboard usage.
  function isSuspiciousClipboardBlocker(type, listener) {
    if (typeof type !== 'string' || typeof listener !== 'function') return false;
    if (!/^(copy|cut|paste|contextmenu|selectstart|keydown|keyup)$/.test(type)) return false;
    const source = Function.prototype.toString.call(listener);
    return /preventDefault\s*\(|return\s+false|stopImmediatePropagation\s*\(/.test(source);
  }

  // Prevents registration of suspicious clipboard-blocking listeners.
  function patchAddEventListener() {
    const nativeAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (isSuspiciousClipboardBlocker(type, listener)) {
        return nativeAdd.call(this, type, function () {}, options);
      }
      return nativeAdd.call(this, type, listener, options);
    };
  }

  // Helper for action button filtering.
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if ((el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return true;
    return false;
  }

  // Helper for action button filtering.
  function visible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // Normalizes text lookup across button/input elements.
  function buttonText(el) {
    return (el.innerText || el.textContent || el.value || '').trim();
  }

  // Finds likely submit/advance controls for Quill's two-step flow.
  function findActionButtons() {
    const selectors = 'button, [role="button"], input[type="button"], input[type="submit"]';
    const candidates = Array.from(document.querySelectorAll(selectors));
    const enabledVisible = candidates.filter((el) => !isDisabled(el) && visible(el));

    const submitLike = enabledVisible.filter((el) => SUBMIT_TEXT.test(buttonText(el)));
    const advanceLike = enabledVisible.filter((el) => ADVANCE_TEXT.test(buttonText(el)));

    return { submitLike, advanceLike };
  }

  // Clicks the first viable candidate action button.
  function clickBest(candidates) {
    for (const button of candidates) {
      try {
        button.click();
        return true;
      } catch (_) {}
    }
    return false;
  }

  // Tries the second-step Continue/Next action with simple throttle.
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

  // Attempts form submit near focused input before generic button click fallback.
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

  // Retries first-step submit shortly after paste until controls enable.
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

  // Paste hook entrypoint for automation.
  function onPasteCapture() {
    void retrySubmitForPaste();
  }

  // Script bootstrap: patch APIs, register listeners, and watch dynamic DOM updates.
  function boot() {
    patchFetch();
    patchXhr();
    patchAddEventListener();

    ['copy', 'cut', 'paste', 'keydown', 'keyup', 'contextmenu', 'selectstart'].forEach((type) => {
      window.addEventListener(type, allowClipboardEvents, true);
    });
    window.addEventListener('paste', onPasteCapture, true);

    const runUnlock = () => unlockInlineHandlers(document);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', runUnlock, { once: true });
    } else {
      runUnlock();
    }

    const observer = new MutationObserver(() => {
      unlockInlineHandlers(document);
      if (state.pendingAdvanceQuestionUid && state.pendingAdvanceQuestionUid === state.currentQuestionUid) {
        void tryAdvanceButton();
      }
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
    log('Initialized');
  }

  boot();
})();
