# screen-qa — screen question answering

Use this skill when the user wants a question answered from what is on their screen (screenshot, exam page,
document, IDE problem statement, chat message) or asks you to read text from an image.

## Choose the entry point

1. **Question text is already available** (the user pasted it, or you already OCR'd it)
   → call `screen_qa_answer` with the full question text.
2. **The question is visible on screen or in a screenshot file**
   → call `screen_qa_solve_screen` (no `imagePath` captures the current screen; pass `imagePath` for a file).
   It returns the OCR'd question *and* the answer, so check that the question was read correctly.
3. **You only need the text** (selection, error message, article, subtitle)
   → call `screen_qa_ocr` (omit `imagePath` to capture the screen).

## Working the answer

- Read the OCR text carefully before trusting it: subscripts, minus signs, fraction bars, `×/÷`, code indentation
  and table borders are the usual OCR casualties. If the text looks truncated or garbled, ask the user to show the
  question larger (zoom the page, maximize the window) and call the tool again.
- For multiple-choice questions keep all options in the question text, e.g.
  `题目：… A. … B. … C. … D. …`. The solver votes across samples; options anchor the vote.
- If the question needs a value typed into a blank, report `【填入答案】` (the `fill` field); otherwise report
  `【最终答案】`.
- Report the confidence: 🟢 高 / 🟡 中 / 🔴 存疑. When it is 🟡 or 🔴, or `verification` failed, say so and show the
  reasoning summary instead of pretending certainty.
- Use `fast: true` for trivial questions (single sample, no verification); raise `samples` to 5-9 for hard math,
  logic, or ambiguous OCR.
- Long questions with several sub-questions: answer them one at a time with separate `screen_qa_answer` calls; do not
  paste unrelated text into one call.

## Configuration and failure modes

- The plugin needs a DeepSeek API key: set it in the plugin settings (`apiKey`) or export `DEEPSEEK_API_KEY` for the
  host process. Without a key the tools return `ok: false` with a configuration hint.
- OCR is on-device (Apple Vision), no network and no extra packages; only the recognized question text is sent to
  `api.deepseek.com`.
- Empty OCR result usually means the screen capture is blank or the window is still loading. macOS requires
  DeepSeek Harness to hold **Screen Recording** permission (System Settings → Privacy & Security → Screen Recording);
  ask the user to grant it and restart the app if `screen_qa_ocr` keeps failing.
- Automatic screen capture only sees the main display. For a secondary display or a single window, ask the user for a
  screenshot file and pass its absolute path as `imagePath`.
