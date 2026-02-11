#!/usr/bin/env python3
"""Analyze a HAR file for copy/paste blocking patterns and print an unlock script."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

BLOCKING_EVENTS = ["copy", "cut", "paste", "contextmenu", "selectstart", "keydown"]
PATTERNS = [
    r"preventDefault\s*\(",
    r"return\s+false",
    r"on(copy|cut|paste|contextmenu|selectstart)\s*=",
    r"addEventListener\s*\(\s*['\"](copy|cut|paste|contextmenu|selectstart|keydown)['\"]",
    r"key(Code|)\s*===?\s*(67|86|88)",
    r"ctrlKey",
    r"metaKey",
]

UNLOCK_SNIPPET = r"""(() => {
  const blocked = new Set(['copy', 'cut', 'paste', 'contextmenu', 'selectstart']);

  const allowEvent = (event) => {
    event.stopImmediatePropagation();
  };

  blocked.forEach((evt) => {
    window.addEventListener(evt, allowEvent, true);
    document.addEventListener(evt, allowEvent, true);
  });

  document.querySelectorAll('*').forEach((el) => {
    blocked.forEach((evt) => {
      const prop = `on${evt}`;
      if (el[prop]) el[prop] = null;
    });
    el.style.userSelect = 'text';
    el.style.webkitUserSelect = 'text';
  });

  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, listener, options) {
    if (blocked.has(type)) {
      return;
    }
    return origAdd.call(this, type, listener, options);
  };

  window.oncopy = null;
  window.oncut = null;
  window.onpaste = null;
  document.oncopy = null;
  document.oncut = null;
  document.onpaste = null;

  console.log('Copy/paste unlock patch applied.');
})();"""


def _read_har(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def _iter_text_responses(har: dict[str, Any]):
    entries = har.get("log", {}).get("entries", [])
    for entry in entries:
        response = entry.get("response", {})
        content = response.get("content", {})
        text = content.get("text")
        mime = (content.get("mimeType") or "").lower()
        url = entry.get("request", {}).get("url", "")
        if not text:
            continue
        if "javascript" in mime or "html" in mime or url.endswith((".js", ".html")):
            yield url, mime, text


def analyze_har(path: Path) -> list[dict[str, Any]]:
    har = _read_har(path)
    findings: list[dict[str, Any]] = []
    compiled = [re.compile(p, re.IGNORECASE) for p in PATTERNS]

    for url, mime, text in _iter_text_responses(har):
        matches: list[str] = []
        for regex in compiled:
            if regex.search(text):
                matches.append(regex.pattern)

        # prioritize direct copy/paste references
        event_hits = [evt for evt in BLOCKING_EVENTS if evt in text.lower()]

        if matches or event_hits:
            findings.append(
                {
                    "url": url,
                    "mime": mime,
                    "patterns": sorted(set(matches)),
                    "events": sorted(set(event_hits)),
                }
            )

    return findings


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Scan a HAR for anti copy/paste handlers and print a browser-console unlock snippet."
    )
    parser.add_argument("har_file", type=Path, help="Path to HAR file")
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print findings as JSON instead of human-readable output",
    )
    args = parser.parse_args()

    findings = analyze_har(args.har_file)

    if args.json:
        print(json.dumps(findings, indent=2))
    else:
        print(f"Analyzed: {args.har_file}")
        if not findings:
            print("No obvious copy/paste blocking patterns were found in text responses.")
        else:
            print("Potential blocking resources:")
            for item in findings:
                print(f"- URL: {item['url']}")
                if item["events"]:
                    print(f"  events: {', '.join(item['events'])}")
                if item["patterns"]:
                    print("  regex matches:")
                    for pat in item["patterns"]:
                        print(f"    - {pat}")

        print("\nPaste this in browser DevTools console on the target page to unlock copy/paste:\n")
        print(UNLOCK_SNIPPET)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
