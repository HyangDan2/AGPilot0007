# CP5-F (WO-P1-CORRECTIVE) acceptance evidence

- Accepted product SHA: `68e816d` (tree `63e359e` == `197a9c7`), branch `hotfix/product-realignment`.
- Run: 2026-11-29 (Q00, desktop chromium + mobile-chromium 390/430, local port 5573).
- Result: 5 passed / 0 failed (S1 video ×2 incl. drag-open, S2 lens, S3 mobile ×2).
- `acceptance-cp5f.spec.ts.txt` is the verification-only spec (`.txt` suffix keeps test runners from collecting it) used for this run; it is archived here for traceability and is not part of the product test suite.
- Screenshots match the spec's `S1…`, `S2…`, `S3…` steps; the QA fixture clip is 3 s and tests cap playbackRate test-only.