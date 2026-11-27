#!/usr/bin/env python3
"""Text-to-answer runner for the DSH screen-qa plugin.

Reads one JSON request from stdin, answers the question through the vendored
screen-qa solver (multi-sample voting, reasoner review, local verification),
and prints one JSON object on stdout. Diagnostics never go to stdout.

Request fields (all optional except question):
    question    str   question text (already OCR'd or typed by the user)
    samples     int   independent samples (default 3)
    verify      bool  run local verification of the answer (default true)
    reasoner    bool  review low-confidence answers with deepseek-reasoner
    fast        bool  single sample, no verification / review
    adaptive    bool  skip extra samples when the first answer verifies
    temperature float sampling temperature (default 0.7)
    baseUrl     str   OpenAI-compatible base URL
    model       str   model name (default deepseek-chat)
    timeoutSec  int   per-request HTTP timeout

Environment: DEEPSEEK_API_KEY (required), PYTHONIOENCODING=utf-8 recommended.
"""
from __future__ import annotations

import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def emit(**payload) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:  # noqa: BLE001
        emit(ok=False, error=f"invalid request JSON: {exc}")
        return 2
    if not isinstance(req, dict):
        emit(ok=False, error="request must be a JSON object")
        return 2

    text = str(req.get("question") or "").strip()
    if not text:
        emit(ok=False, error="question is empty")
        return 2

    api_key = (os.environ.get("DEEPSEEK_API_KEY") or "").strip()
    if not api_key:
        emit(
            ok=False,
            error=(
                "missing DeepSeek API key: set the plugin's apiKey config field "
                "or the DEEPSEEK_API_KEY environment variable"
            ),
        )
        return 4

    from deepseek_api import DeepSeekClient  # noqa: E402
    from solver import Solver  # noqa: E402

    fast = bool(req.get("fast"))
    samples = 1 if fast else max(1, int(req.get("samples") or 3))
    model = str(req.get("model") or "deepseek-chat")
    base_url = str(req.get("baseUrl") or "https://api.deepseek.com")
    use_reasoner = bool(req.get("reasoner", True)) and not fast and model != "deepseek-reasoner"
    try:
        timeout_sec = max(10, int(req.get("timeoutSec") or 120))
    except (TypeError, ValueError):
        timeout_sec = 120

    client = DeepSeekClient(api_key, base_url, model, timeout_sec)
    solver = Solver(
        client,
        samples=samples,
        verify=bool(req.get("verify", True)) and not fast,
        temperature=float(req.get("temperature", 0.7)),
        escalate=bool(req.get("escalate", True)) and not fast,
        reasoner="deepseek-reasoner" if use_reasoner else "",
        dual=False,
        adaptive=bool(req.get("adaptive", True)) and not fast,
    )

    started = time.time()
    try:
        res = solver.solve(text)
    except Exception:  # noqa: BLE001
        emit(
            ok=False,
            error="solver crashed: " + traceback.format_exc()[-1200:],
            elapsedSec=round(time.time() - started, 1),
        )
        return 5

    emit(
        ok=True,
        answer=(res.answer or "").strip(),
        fill=(res.fill or "").strip(),
        confidence=res.confidence or "未知",
        agreement=round(float(res.agreement or 0), 3),
        calls=int(res.calls or 0),
        elapsedSec=round(time.time() - started, 1),
        check=res.check or "",
        checkNote=(res.check_note or "").strip(),
        reasonerUsed=bool(res.r1),
        reasoning=(res.reasoning or "").strip()[:1500],
        error=(res.error or "").strip()[:600],
        warnings="；".join(str(w) for w in (res.warnings or []))[:400],
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
