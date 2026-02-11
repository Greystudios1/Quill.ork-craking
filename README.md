# Quill.ork-craking

Tampermonkey userscript for Quill that:

1. Re-enables copy/paste, context menu, and text selection on locked activity pages.
2. Automatically copies the currently active question details to your clipboard.

## Install

1. Install the Tampermonkey browser extension.
2. Create a new userscript in Tampermonkey.
3. Paste the contents of `unlock_copy_paste.user.js`.
4. Save, then reload the target Quill activity page.

## How auto-copy works

The script listens to Quill API responses in-browser:

- `GET /api/v1/activities/<activity_uid>/questions.json` to load question objects.
- `GET /api/v1/active_activity_sessions/<session_id>.json` to detect `currentQuestion`.

When both are available, it builds a clean clipboard payload for the active question UID:

- `prompt` (HTML stripped, e.g. `<p>...</p>` removed)
- `cues` (word bank options)
- `cuesLabel`
- `instructions`

Example output format:

```text
Where ____ we playing soccer?

is
are

action words

Rewrite the sentence using the correct action word.
```

## Notes

- Scope is intentionally limited to `*.quill.org` via userscript metadata.
- Browser clipboard permissions can vary; the script tries `navigator.clipboard.writeText` first, then `document.execCommand('copy')` fallback.
- Use only where you are authorized to modify page behavior.
