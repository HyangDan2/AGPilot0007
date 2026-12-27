# Beta Integration Scorecard

WO-P2-BETA-INTEGRATION · 2026-12-15 KST · 판정은 실행 증거에만 근거한다. Phase 2의 FAIL·UNVERIFIED는 승계하며, 이번 통합으로 PASS로 바꾸지 않는다.

## BI Gate (Beta 통합)

| Gate | 판정 | 증거 |
| --- | --- | --- |
| BI-G01 기준선 무결성 | PASS | Main `3b3c43a`, Beta `a9fac9e`, Engineering HEAD `d3ef00a`, 검증 코드 `265f11b`의 원격 값 일치. `main` 무접촉, 강제 push·태그 없음. |
| BI-G02 통합 트리 충실성 | PASS | `a9fac9e`에서 분기한 `chore/p2-beta-integration`에 `--no-ff` 병합. 병합 트리가 `d3ef00a`와 동일, 충돌 0건. beta 고유 커밋 0개로 유실 없음. |
| BI-G03 클린 의존성 설치 | PASS | `npm ci` 22초, 오류 0 (node v22.24.0 / npm 10.9.9). |
| BI-G04 타입 검사 | PASS | `npx tsc --noEmit` 오류 0. |
| BI-G05 자동 회귀 | PASS | `npm test` 1,012 passed / 21 skipped (116 files). Phase 2 종결 수치와 동일. |
| BI-G06 Beta·Production 빌드 | PASS | `build:beta` 25초, `build` 26초 성공. 경고는 기존 청크 크기 경고뿐. |
| BI-G07 정적 자산·모델 경로·Base URL | PASS | 기본 모델 5종·ORT 1.31.1 동봉, 런타임 요청이 같은 오리진 `/models/`·`/ort/`. `index.html`·manifest·registerSW가 `/AGPilot0007/beta/` 정합. |
| BI-G08 PWA SW·캐시 버전 | PASS | `cacheId: film-studio-beta`, precache 58 / 12,736 KiB, scope·allowlist 정합, `sw-beta-handover.js` importScripts 유지, `models/**` 프리캐시 제외. |
| BI-G09 Beta 번들 스모크 | PASS | BT-01~BT-14 실행 완료(아래 표). AI Subject Matte 추론과 보케 픽셀은 환경 한계로 UNVERIFIED로 명시. |
| BI-G10 Beta 배포·라이브 검증 | PASS | PR #30 병합(`0b9198c`) → Beta run **49355005090** build-beta·deploy 모두 success (Pages URL https://hyangdan2.github.io/AGPilot0007/beta/). 라이브 문서는 `assets/index-CMyaflf1.js`, 앱 메뉴 빌드 ID **`0b9198c-beta`** = 병합 커밋. 라이브에서 SW 활성·제어, 캐시 `film-studio-beta-precache-v2-…` 58 엔트리, Depth 모델·ORT가 라이브 베이스 경로에서 로드되어 `Ready`까지 확인. |

## BT Smoke (빌드 산출물 `dist-beta` 대상, Chromium 158 headless)

| ID | 항목 | 판정 | 증거 |
| --- | --- | --- | --- |
| BT-01 | Film Studio 최초 진입 | PASS | 홈 셸·필름 9종·편집기 마운트, 문서가 Beta 번들 자산(`/AGPilot0007/beta/assets/index-…`)을 참조. 콘솔 오류 0. |
| BT-02 | Photo Workspace·가져오기 | PASS | `input[type=file]`로 실사진 1장 디코드, 캔버스·우측 패널 마운트, 오류 0. |
| BT-03 | Film Profile·LUT·색 | PASS | SKELD 전환 시 `luts/*.cube` 요청이 모두 베이스 경로, 프로필 설명 갱신, Film Strength·Color Lab 동작. |
| BT-04 | Crop/Rotate·Guided Upright | PASS | 오버레이에 가이드 2개를 실제 포인터 드래그로 그리고 Apply 활성화·적용, Export 진입 유지. |
| BT-05 | AI Subject Mask | PARTIAL | 패널 진입·`matte-status: Not loaded`·2.5초 대기 중 `models/`·`ort/` 요청 0(암묵 로드 없음) 확인. **추론 UNVERIFIED**: 이 호스트는 WebGPU 어댑터가 없다(SwiftShader). |
| BT-06 | AI Depth Inference | PASS | `Analyze depth` 클릭 후 `depth-anything-v2-small-q4f16.onnx`+`ort/1.31.1` 동일 오리진 로드, `Ready · 392px`(약 8초), Focus range 활성화, 오류 0. |
| BT-07 | Lens Blur·Focus Range | PARTIAL | Depth 모드에서 실측 심도 위에서 Aperture 2.8·Focus range 40% 반영, 렌즈 스테이지 유지. **보케 픽셀 UNVERIFIED**: 소프트웨어 WebGL. Phase 2 GPU 증적 승계. |
| BT-08 | Depth Brush·Local Mask | PASS | Local masks 표면(`mask-layer-panel`) 열림, 브러시 소스 선택 동작, 오류 0. |
| BT-09 | Preview·Export | PASS | Export 모달 → Prepare Photo → Stage B → Download File로 파일명 수신(`HD2Lab_FilmStudio.*`). |
| BT-10 | Recipe 지속성 | PASS | Exposure 1.5 편집 후 새로고침 → Continue Editing으로 복귀, 값 1.5 유지. |
| BT-11 | Workspace 전환·재편집 | PASS | 폴더로 사진 2장 적재, 썸네일 2개, 사진별 재편집 진입. |
| BT-12 | Batch Export | PASS | 다중 사진 워크스페이스에서 Batch Export 진입 노출. 상세 흐름은 `batch-export.spec.ts` 1 PASS. |
| BT-13 | Video Workspace | PASS | 3초 클립 적재·타임라인·Trim(0.50–1.50s)·등급 적용 Export·취소/재시도까지 `video-workspace.spec.ts` 3 PASS. |
| BT-14 | 모바일 브라우저(에뮬레이션) | PASS | Pixel 7 프로필 390×844: 가로 오버플로 0, Tools 시트 5탭·phase-tools 노출, 프리뷰 최장변 ≤1024, 진입·시트 동안 모델·런타임 요청 0. **실기기 UNVERIFIED**. |
| BT-15 | PWA 갱신·새 버전 로딩 | PASS | 이전 빌드(`index-73ktCUlY`, `018c39f`)를 서빙한 상태에서 새 빌드(`index-DiP3DNjP`, `6dfc6b3`)로 교체 → SW 갱신·자동 1회 새로고침·문서 자산이 모두 새 빌드로 전환, 구/신 혼합 로딩 0. 라이브에서는 배포된 `sw.js`가 `sw-beta-handover.js`를 import하고 현재 자산(`index-CMyaflf1.js`)과 `index.html` revision을 프리캐시에 포함하며, 등록 범위가 라이브 베이스와 일치함을 확인했다. |

## Phase 2 동결 판정 (변경 없음)

| Gate | 판정 |
| --- | --- |
| P2-G06 실사진 경계 | FAIL |
| P2-G07 AI/GPU 리소스 안정성 | FAIL (공식 GPU P95 +22.73%) |
| P2-G09 고해상도 Export | FAIL (3073×2049 ±3 LSB) |
| P2-G10 Preview/Export Parity | FAIL |
| HF-06.1 G06 Bokeh 직경 | FAIL (64.39%) |
| HF-06.1 G07 경계 폭 | FAIL (+1150%) |
| Aperture-aware PSF | NO-GO |
| PO 원본 사진 UAT | UNVERIFIED |
| 실기기 모바일 | UNVERIFIED |

나머지 P2 Gate(G01~G05, G08, G11~G13)는 Phase 2의 PASS를 그대로 유지한다.
