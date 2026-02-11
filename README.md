# Quill.ork-craking

Tampermonkey userscript:

- `quill_unlock_clipboard_autocopy_question_autosubmit.user.js`

What it does:

- Unlocks copy/cut/paste/select/context-menu restrictions.
- Watches Quill question/session APIs to detect the active question.
- Copies a cleaned, full question payload (prompt, cues, cues label, instructions).
- On paste, auto-submits and then auto-clicks the follow-up continue/next button.
- Repeats the submit/advance flow for each next question by tracking Quill session snapshots from both API responses and active session PUT request bodies.


Troubleshooting:

- If Tampermonkey shows a `SUBMIT_TEXT has already been declared` parse error, disable/remove older Quill scripts so only this one runs.
- This script is designed to avoid breaking normal paste/input handlers while still removing common clipboard blockers.
