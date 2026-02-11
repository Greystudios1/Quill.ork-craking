# Quill.ork-craking

Tampermonkey userscript:

- `quill_unlock_clipboard_autocopy_question_autosubmit.user.js`

What it does:

- Unlocks copy/cut/paste/select/context-menu restrictions.
- Watches Quill APIs and handles the two-step submit flow.
- Copies cleaned full question details (prompt, cues, cues label, instructions).
- Adds fallback detection when `active_activity_sessions` returns 404:
  - infers question UID from `https://cms.quill.org/questions/<uid>/responses`
  - falls back to visible DOM prompt/cue extraction.
- Adds user-gesture copy fallbacks for clipboard security:
  - floating **Copy Quill Question** button
  - **Alt+C** hotkey.

Troubleshooting:

- If Tampermonkey shows `SUBMIT_TEXT has already been declared`, disable/remove older Quill scripts so only this one runs.
- If background auto-copy is blocked by browser permissions, use the copy button or Alt+C (both are direct user gestures).
