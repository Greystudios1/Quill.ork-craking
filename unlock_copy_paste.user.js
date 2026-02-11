// ==UserScript==
// @name         Unlock Copy/Paste + Auto-Copy Quill Prompt
// @namespace    https://local.quill.ork
// @version      1.1.0
// @description  Re-enable copy/paste and automatically copy the active Quill question prompt.
// @author       Quill
// @match        *://*.quill.org/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const BLOCKED_EVENTS = new Set(['copy', 'cut', 'paste', 'contextmenu', 'selectstart']);
  const KEY_COMBOS = new Set(['KeyC', 'KeyV', 'KeyX', 'Insert']);

  const QUESTIONS_RE = /\/api\/v1\/activities\/([^/]+)\/questions\.json(?:\?.*)?$/;
  const SESSION_RE = /\/api\/v1\/active_activity_sessions\/([^/.]+)\.json(?:\?.*)?$/;

  let questionsByUid = {};
  let questionSet = [];
  let currentQuestionUid = null;
  let lastCopiedQuestionUid = null;

  function log(message, extra) {
    if (typeof extra === 'undefined') {
      console.info(`[unlock-copy-paste] ${message}`);
    } else {
      console.info(`[unlock-copy-paste] ${message}`, extra);
    }
  }

  async function copyToClipboard(text) {
    if (!text) return false;

    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      // Fall through to execCommand fallback.
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    textarea.style.left = '-9999px';

    const root = document.documentElement || document.body;
    if (!root) return false;

    root.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);

    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    }

    textarea.remove();
    return ok;
  }

  function stripHtml(value) {
    if (typeof value !== 'string') return '';

    const withLineBreaks = value
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*\/p\s*>/gi, '\n');

    const noTags = withLineBreaks.replace(/<[^>]*>/g, '');

    const textarea = document.createElement('textarea');
    textarea.innerHTML = noTags;
    return textarea.value.replace(/\u00a0/g, ' ').trim();
  }

  function normalizeList(value) {
    if (!Array.isArray(value)) return [];
    return value
      .map((entry) => {
        if (typeof entry === 'string') return stripHtml(entry);
        if (entry && typeof entry === 'object') {
          if (typeof entry.text === 'string') return stripHtml(entry.text);
          if (typeof entry.label === 'string') return stripHtml(entry.label);
          if (typeof entry.value === 'string') return stripHtml(entry.value);
        }
        return '';
      })
      .filter(Boolean);
  }

  function buildQuestionText(questionUid) {
    if (!questionUid || !questionsByUid || typeof questionsByUid !== 'object') return null;
    const question = questionsByUid[questionUid];
    if (!question || typeof question !== 'object') return null;

    const prompt = stripHtml(question.prompt || '');
    if (!prompt) return null;

    const sections = [prompt];

    const cues = normalizeList(question.cues);
    if (cues.length) sections.push(cues.join('\n'));

    const cuesLabel = stripHtml(question.cuesLabel || question.cues_label || '');
    if (cuesLabel) sections.push(cuesLabel);

    const instructions = stripHtml(question.instructions || '');
    if (instructions) sections.push(instructions);

    return sections.join('\n\n').trim();
  }

  async function syncClipboardFromState(reason) {
    if (!currentQuestionUid || currentQuestionUid === lastCopiedQuestionUid) return;

    const questionText = buildQuestionText(currentQuestionUid);
    if (!questionText) return;

    const copied = await copyToClipboard(questionText);
    if (copied) {
      lastCopiedQuestionUid = currentQuestionUid;
      log(`Copied question details for ${currentQuestionUid} (${reason})`, questionText);
    } else {
      log(`Unable to copy question details for ${currentQuestionUid}; clipboard permission may be restricted.`);
    }
  }

  function extractCurrentQuestionUid(sessionPayload) {
    if (!sessionPayload || typeof sessionPayload !== 'object') return null;

    const currentQuestion = sessionPayload.currentQuestion;
    if (typeof currentQuestion === 'string') {
      return currentQuestion;
    }

    if (currentQuestion && typeof currentQuestion === 'object') {
      if (typeof currentQuestion.question === 'string') return currentQuestion.question;
      if (typeof currentQuestion.question_uid === 'string') return currentQuestion.question_uid;
      if (typeof currentQuestion.uid === 'string') return currentQuestion.uid;
    }

    return null;
  }

  function handleQuestionsPayload(payload, url) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

    questionsByUid = payload;
    log('Loaded questions map.', { url, count: Object.keys(questionsByUid).length });
    void syncClipboardFromState('questions-loaded');
  }

  function handleSessionPayload(payload, url) {
    if (!payload || typeof payload !== 'object') return;

    if (Array.isArray(payload.questionSet)) {
      questionSet = payload.questionSet.slice();
    }

    const nextUid = extractCurrentQuestionUid(payload);
    if (nextUid) {
      currentQuestionUid = nextUid;
      log('Session state updated.', { url, currentQuestionUid, questionSetSize: questionSet.length });
      void syncClipboardFromState('session-updated');
    }
  }

  function parseAndRouteJson(url, text) {
    if (!url || !text) return;

    let payload;
    try {
      payload = JSON.parse(text);
    } catch (_) {
      return;
    }

    if (QUESTIONS_RE.test(url)) {
      handleQuestionsPayload(payload, url);
      return;
    }

    if (SESSION_RE.test(url)) {
      handleSessionPayload(payload, url);
    }
  }

  function installNetworkHooks() {
    const nativeFetch = window.fetch;
    window.fetch = async function patchedFetch(...args) {
      const response = await nativeFetch.apply(this, args);

      try {
        const request = args[0];
        const url = typeof request === 'string' ? request : request && request.url;
        if (typeof url === 'string' && (QUESTIONS_RE.test(url) || SESSION_RE.test(url))) {
          const clone = response.clone();
          const text = await clone.text();
          parseAndRouteJson(url, text);
        }
      } catch (_) {
        // Ignore parse/network hook errors.
      }

      return response;
    };

    const nativeOpen = XMLHttpRequest.prototype.open;
    const nativeSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
      this.__unlockCopyPasteUrl = typeof url === 'string' ? url : String(url || '');
      return nativeOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function patchedSend(...args) {
      this.addEventListener('load', () => {
        try {
          const url = this.__unlockCopyPasteUrl;
          if (!url || (!QUESTIONS_RE.test(url) && !SESSION_RE.test(url))) return;
          if (typeof this.responseText === 'string') {
            parseAndRouteJson(url, this.responseText);
          }
        } catch (_) {
          // Ignore parse/network hook errors.
        }
      });

      return nativeSend.apply(this, args);
    };
  }

  function neutralizeInlineHandlers(node) {
    if (!(node instanceof Element)) return;

    for (const eventName of BLOCKED_EVENTS) {
      const propName = `on${eventName}`;
      if (typeof node[propName] === 'function') {
        node[propName] = null;
      }
      if (node.hasAttribute(propName)) {
        node.removeAttribute(propName);
      }
    }

    const style = node.style;
    style.setProperty('user-select', 'text', 'important');
    style.setProperty('-webkit-user-select', 'text', 'important');
    style.setProperty('-moz-user-select', 'text', 'important');
    style.setProperty('-ms-user-select', 'text', 'important');
    style.setProperty('-webkit-touch-callout', 'default', 'important');
  }

  function neutralizeTree(root) {
    if (!root) return;
    neutralizeInlineHandlers(root);
    if (!(root instanceof Element || root instanceof Document || root instanceof DocumentFragment)) {
      return;
    }

    if ('querySelectorAll' in root) {
      for (const el of root.querySelectorAll('*')) {
        neutralizeInlineHandlers(el);
      }
    }
  }

  function captureAllow(event) {
    event.stopImmediatePropagation();
  }

  function isBlockedShortcut(event) {
    if (!(event.ctrlKey || event.metaKey)) return false;
    if (event.code && KEY_COMBOS.has(event.code)) return true;

    const key = (event.key || '').toLowerCase();
    return key === 'c' || key === 'v' || key === 'x' || key === 'insert';
  }

  function captureAllowKeydown(event) {
    if (isBlockedShortcut(event)) {
      event.stopImmediatePropagation();
    }
  }

  for (const type of BLOCKED_EVENTS) {
    window.addEventListener(type, captureAllow, true);
    document.addEventListener(type, captureAllow, true);
  }
  window.addEventListener('keydown', captureAllowKeydown, true);
  document.addEventListener('keydown', captureAllowKeydown, true);

  const nativeAddEventListener = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function patchedAddEventListener(type, listener, options) {
    if (BLOCKED_EVENTS.has(type)) {
      return;
    }

    if (type === 'keydown' && typeof listener === 'function') {
      const source = Function.prototype.toString.call(listener);
      const suspicious =
        /preventDefault\s*\(/.test(source) &&
        /(ctrlKey|metaKey|keyCode|\.key\s*===?\s*['"]?[cvx]|copy|paste|cut)/i.test(source);

      if (suspicious) {
        return;
      }
    }

    return nativeAddEventListener.call(this, type, listener, options);
  };

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes' && mutation.target instanceof Element) {
        neutralizeInlineHandlers(mutation.target);
      }
      for (const node of mutation.addedNodes) {
        neutralizeTree(node);
      }
    }
  });

  const start = () => {
    installNetworkHooks();
    neutralizeTree(document);

    observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'oncopy',
        'oncut',
        'onpaste',
        'oncontextmenu',
        'onselectstart',
        'style',
      ],
    });

    window.oncopy = null;
    window.oncut = null;
    window.onpaste = null;
    window.oncontextmenu = null;
    document.oncopy = null;
    document.oncut = null;
    document.onpaste = null;
    document.oncontextmenu = null;

    log('Userscript active. Waiting for questions/session payloads.');
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
