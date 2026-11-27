# Screen Q&A

Answer questions that are on your screen: the plugin takes a macOS screen capture, reads the question with Apple
Vision OCR (on-device, no network), and answers it with DeepSeek multi-sample voting, reasoner review, and local
verification — the same engine as the [screen-qa](https://github.com/qiancheng19494/screen-qa) desktop app.

## Tools

| Tool | What it does |
| --- | --- |
| `screen_qa_ocr` | Read text from an image (or a fresh screen capture) line by line. |
| `screen_qa_answer` | Answer a question text with 3 samples by default, majority vote, 🟢/🟡/🔴 confidence, optional `deepseek-reasoner` review and numeric verification. |
| `screen_qa_solve_screen` | One shot: capture → OCR → answer, returning both the read question and the answer. |

## Requirements

- macOS (Apple Vision OCR; the helper is compiled from `ocr/ocr.swift` on first use with the system Swift toolchain).
- Python 3 (the system `/usr/bin/python3` is enough; the solver is vendored and uses only the standard library).
- A DeepSeek API key: fill `apiKey` in the plugin settings, or export `DEEPSEEK_API_KEY`.
- Screen Recording permission for DeepSeek Harness (System Settings → Privacy & Security → Screen Recording) for
  automatic screen captures.

## Privacy

OCR runs entirely on this Mac. Only the recognized question text is sent to the configured DeepSeek API endpoint.
Screenshots are stored in a temporary directory and deleted after use unless `keepScreenshots` is enabled.

## Configuration

`apiKey`, `model`, `baseUrl`, `samples`, `temperature`, `verify`, `adaptive`, `reasoner`, `pythonPath`,
`timeoutSec`, `screenshotDir`, `keepScreenshots`. See the plugin settings page.

## Credits

Answering engine, prompts, verification rules and the original Windows UI come from
[screen-qa](https://github.com/qiancheng19494/screen-qa) (MIT). This bundle vendors the pure-stdlib subset of that
engine for macOS, adds Apple Vision OCR, and exposes the workflow as DeepSeek Harness tools.
