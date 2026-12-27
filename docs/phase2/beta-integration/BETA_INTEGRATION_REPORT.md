# WO-P2-BETA-INTEGRATION · Beta 통합 및 UAT 준비 보고

2026-12-15 KST · Film Studio Phase 2 · **PO UAT READY · Beta 배포 완료**

Phase 2 검증 코드를 Beta에 통합하고, 배포 대상 번들 자체를 스모크했다. Phase 2의 FAIL·UNVERIFIED 판정은 하나도 바꾸지 않았다. 이 문서는 통합·검증·스모크의 실행 결과를 기록하며, 배포 단계의 중단 사유와 해결 절차는 9장과 [릴리스 매니페스트](BETA_RELEASE_MANIFEST.json) `deployment` 항목에 있다.

## 1. 기준선

| 항목 | SHA |
| --- | --- |
| 동결 Main | `3b3c43a59d822897a6c377025205960a6e54c9b3` |
| 통합 전 Beta (= 롤백 기준선) | `a9fac9e924dbcda55140091aba69584978478b8e` |
| Phase 2 Engineering HEAD | `d3ef00a39d2f7d535920a826fd286bfd1f73c43c` |
| Phase 2 검증 코드 | `265f11b9b16e52e179cdf73b0bc9348ea824539d` |

세 원격 브랜치 HEAD는 착수 시점에 위 값과 일치했다. `265f11b..d3ef00a`는 보고서 8종과 HARNESS_GUIDE 6줄만 추가한 문서 커밋으로, 제품 코드·테스트 하네스 변경이 없다.

**Beta는 Phase 2 브랜치의 조상이다.** `merge-base(beta, feat/p2-final-closure) = a9fac9e`이며 beta 고유 커밋은 0개, Phase 2 고유 커밋은 25개다. 따라서 통합에서 의미 충돌이 발생할 수 없고, beta의 HF‑02 `ortUrl` 핫픽스는 이미 Phase 2 이력에 포함되어 있다.

## 2. 통합

- 격리 브랜치 `chore/p2-beta-integration`을 `a9fac9e`에서 만들고 `--no-ff`로 `feat/p2-final-closure`를 병합했다. 병합 커밋 트리는 `d3ef00a`와 **완전히 동일**하다(`git diff --stat d3ef00a HEAD` 출력 없음).
- 충돌 0건. beta의 배포 워크플로(`.github/workflows/beta.yml`, `deploy.yml`), PWA 핸드오버 스크립트, Recipe/Workspace 스키마는 그대로 유지됐다. 되돌릴 beta 고유 변경은 없었다.
- `main` 접근 없음, 강제 push 없음, 태그/릴리스 생성 없음.

## 3. 필수 검증

| 검증 | 명령 | 결과 |
| --- | --- | --- |
| 클린 의존성 설치 | `npm ci` | PASS · 22초 · node v22.24.0 / npm 10.9.9 |
| 타입 검사 | `npx tsc --noEmit` | PASS · 오류 0 |
| 단위·통합 회귀 | `npm test` | PASS · 1,012 passed / 21 skipped (116 files) |
| Beta 빌드 | `npm run build:beta` | PASS · 25초 · `dist-beta` 220 MB |
| Production 빌드 호환 | `npm run build` | PASS · 26초 · 청크 크기 경고만 기존과 동일 |
| 정적 자산·모델 경로 | 번들 검사 | PASS · 모델 5종 + ORT 1.31.1 동봉, 경로 일치 |
| PWA SW·캐시 | `dist-beta/sw.js`, manifest 검사 | PASS · precache 58 / 12,736 KiB |
| Base URL | `index.html`, manifest, registerSW | PASS · `/AGPilot0007/beta/` 정합 |

단위 회귀 수치는 Phase 2 종결 보고와 같다(1,012 / 21). 새로 추가한 테스트는 없다.

### 3.1 정적 자산과 AI 모델

- `dist-beta/models`에 기본 탑재 5종이 모두 있다: `birefnet-lite-512-fp16.onnx`(98,451,949 B), `depth-anything-v2-small-q4f16.onnx`(19,126,267 B), `modnet-512-fp16.onnx`(12,984,781 B), `pp-mobileseg-base-ade20k.onnx`(24,139,151 B), `u2netp.onnx`(4,574,861 B).
- `dist-beta/ort/1.31.1`에 `ort.webgpu.min.mjs`, `ort-wasm-simd-threaded.asyncify.mjs/.wasm`이 있다. 소스의 `SEMANTIC_ORT_PATH`와 일치한다.
- 소스가 이름으로 참조하지만 번들에 없는 모델(1024·fp32·general·isnet 계열)은 후보 항목이며, 코드에 Hugging Face 원격 폴백 URL이 함께 정의되어 있고 기본 파이프라인이 선택하지 않는다. 누락이 아니라 설계다.
- 런타임 요청으로 확인: Depth 추론 시 `models/depth-anything-v2-small-q4f16.onnx`와 `ort/1.31.1/*`만 같은 오리진에서 받았다(외부 CDN 요청 0).

### 3.2 PWA

`manifest.webmanifest`의 `id`·`scope`·`start_url`은 `/AGPilot0007/beta/`, `display: standalone`. `registerSW.js`는 `/AGPilot0007/beta/sw.js`를 같은 scope로 등록한다. 생성된 워커는 `cacheId: film-studio-beta`, `navigateFallbackAllowlist: ^/AGPilot0007/beta(?:/|$)`, beta 전용 `importScripts: ['sw-beta-handover.js']`를 포함하고 `models/**`는 프리캐시에서 제외한다. 핸드오버 스크립트는 활성화 시 열린 창에 `AGPILOT0007_SW_ACTIVATED`를 보내고, 문서가 스스로 1회 새로고침하는 현재 계약을 그대로 유지한다.

## 4. Beta 번들 스모크

스모크는 **개발 서버가 아니라 빌드 산출물**을 대상으로 했다. `dist-beta`를 GitHub Pages와 같은 베이스 경로(`/AGPilot0007/beta/`)로 서빙하는 정적 서버를 띄우고 Playwright(Chromium 158.0.8127.18, headless)로 실제 제품 UI를 조작했다. 항목별 판정은 [Beta Scorecard](BETA_SCORECARD.md)에 있다.

- BT-01~BT-14: 전 항목 실행. BT-15(PWA 갱신)는 최종 빌드에서 이전 빌드→새 빌드 교체 시나리오로 별도 검증한다.
- AI Depth 추론은 이 호스트에서도 실제로 동작했다: 모델 다운로드 → `Estimating depth…` → `Ready · 392px`(약 8초), Focus range UI 활성화, 콘솔 오류 0.
- AI Subject Matte 추론은 실행하지 못했다. 이 호스트의 WebGL2는 SwiftShader 소프트웨어이고 `navigator.gpu.requestAdapter()`가 null을 반환한다(WebGPU 어댑터 없음). 모델 다운로드·추론은 **UNVERIFIED**로 남긴다.
- 렌즈 보케 픽셀 자체도 소프트웨어 WebGL에서는 검증 대상이 아니다. Phase 2의 GPU 증적을 그대로 인용하고 새 판정을 만들지 않았다.

### 4.1 저장소 자체 회귀 스펙을 번들에 실행한 결과

| 스펙 | 결과 |
| --- | --- |
| `navigation.spec.ts` | 10 PASS |
| `export.spec.ts` + `batch-export.spec.ts` + `adjustment-recipe.spec.ts` + `curve-endpoints.spec.ts` | 10 PASS |
| `develop-wiring`·`workflow`·`color-mixer` 묶음 | 11 PASS · 1 skip · 2 FAIL(하네스 전용) |
| `responsive.spec.ts` | 8 PASS |
| `video-workspace.spec.ts` | 3 PASS · 1 skip |
| `mobile-ui-parity.spec.ts` | 2 FAIL · 4 skip |

번들에서 실행할 수 없는 스펙과 그 이유는 아래와 같다. 모두 **제품 결함이 아니라 하네스 조건**이며, 같은 트리에서 개발 서버로 실행해 동일 결과를 확인했다.

| 스펙 | 실행 불가 사유 |
| --- | --- |
| `color-mixer`, `geometry-contract`, `geometry-preview-export`, `lens-blur-*`, `mask-editor`, `workspace-cp3`, `workspace-detail`, `retro90` 등 | `import('../../src/...')`로 앱 모듈을 직접 가져온다. Vite 개발 서버만 제공하는 경로라 번들에는 존재하지 않는다. |
| `optical-*`, `source-stage-*`, `hf06*`, `p2-optical-closure`, `render-parity` 등 | `/tools/*.html` 엔지니어링 하네스 페이지를 대상으로 한다. 번들에 포함되지 않는다(Phase 2 GPU 호스트 증적으로 대체). |
| `ios-crash-hotfix` | `/src/stores/*` 직접 import. 번들에서는 실패하고, 개발 서버에서는 1 PASS / 1 skip으로 통과한다. |

### 4.2 기존 스펙 드리프트 (신규 결함 아님)

`mobile-ui-parity.spec.ts`의 두 뷰포트 테스트(390×844, 430×932)는 `lens-blur-section`이라는 **현재 코드에 없는 testid**를 요구하고, Geometry·Local masks가 전화기에 "없다"고 단정한다. Phase 2에서 일반 사진의 Guided Upright·Local Mask를 모바일에서도 복원했으므로 이 기대가 코드보다 뒤처졌다. 같은 실패가 개발 서버에서도 동일하게 재현되어 통합 회귀가 아님을 확인했다. 스펙 수정은 이번 워크오더 범위(최소 통합 결함 교정)를 넘으므로 손대지 않고 백로그로 남긴다.

## 5. 증적 복구

`AGPilot0007_WO-P2-FINAL-CLOSURE_265f11b_Evidence.zip`(13,179,407 B, SHA‑256 `d4538fe4…`)은 원격에서 확보하지 못했다. 저장소 트리, 릴리스 2건(`engineering-wo-hf-06.1.1`, `engineering-wo-hf-06.1.3` — Optical Gallery ZIP만 있음), 액션 아티팩트 53건(전부 `film-studio-beta`/`production-root`), 코드 검색 모두 0건이다. 매니페스트가 `committedToGit: false`, 배포물 `private local Engineering artifact`로 선언한 것과 일치한다. **EVIDENCE_UNAVAILABLE**로 기록하며 작업을 차단하지 않았다.

## 6. 신규 결함

통합·검증·스모크에서 **새 결함 없음**. 관측된 예외는 위 4.2의 스펙 드리프트, 4.1의 하네스 조건, 로컬 영상 픽스처 길이 요구(3초 클립)뿐이며 모두 제품 동작과 무관하다.

## 7. 배포와 롤백

- Beta 배포는 `push: branches: [beta]`로 동작하는 기존 `.github/workflows/beta.yml`을 그대로 쓴다(요구: `npm ci` → `generate-luts` → `npm test` → `build:beta` → Pages 조립·배포). Beta URL은 `https://hyangdan2.github.io/AGPilot0007/beta/`이다.
- **롤백 기준선은 `a9fac9e924dbcda55140091aba69584978478b8e`**다. 이 SHA는 2026‑12‑07 run `47758463659`로 배포에 성공한 마지막 Beta이며, 문제가 생기면 beta를 이 SHA로 되돌리는 것만으로 배포 전 상태로 복구된다.
- `main` 병합, 릴리스/태그, Phase 3 착수는 하지 않는다.

## 8. PO UAT

절차·재현 조건·읽는 법은 [PO UAT 안내](PO_UAT_GUIDE.md)에 있다. Phase 2에서 열린 FAIL/UNVERIFIED(P2‑G06/G07/G09/G10, HF‑06.1 G06/G07, Aperture PSF NO‑GO, PO 원본 사진·실기기)는 이번 통합으로 상태가 바뀌지 않았고, UAT에서 그 항목을 다시 확인해야 한다.

## 9. 배포 실행 결과

PR #30을 beta에 병합(`0b9198c`)하자 Beta 워크플로가 시작됐다. 첫 실행(run 49353055119)은 빌드 단계(`npm ci`, `generate-luts`, `npm test`, `build:beta`, 아티팩트 업로드)를 모두 통과했지만, Pages 조립 직전의 "Fetch approved production snapshot" 단계에서 중단됐다.

**원인은 이번 통합과 무관한 기존 인프라 조건이다.** `tools/deployment/fetch-production.mjs`는 승인된 production 스냅샷을 요구한다. main `3b3c43a`(2026‑12‑10, `src/index.css` 글꼴 스택 변경)의 `github-pages` 아티팩트는 보존되어 있지 않고(저장소 전체 0건), 남아 있던 최신 `production-root` 스냅샷의 `mainSha`는 `dba3a8f`(2026‑11‑18)라 build inputs가 달라 승인되지 않았다. 그래서 스크립트가 설계대로 배포를 거부했다. 마지막 Beta 배포 성공이 2026‑12‑07(main 변경 전)인 것과 일치한다.

PO 결정에 따라 **main 콘텐츠를 바꾸지 않은 채 기존 main 배포 run 48506979871을 재실행**해 승인 스냅샷을 새로 만들고(`github-pages` 아티팩트 생성 확인), Beta 워크플로를 다시 실행했다.

| 단계 | run | 결과 |
| --- | --- | --- |
| main 재실행 (3b3c43a) | 48506979871 | success · `github-pages` 아티팩트 생성 |
| Beta 배포 (0b9198c) | 49355005090 | build-beta success · deploy success |

### 라이브 검증 (https://hyangdan2.github.io/AGPilot0007/beta/)

- 배포 문서가 `assets/index-CMyaflf1.js`를 참조하고, 앱 메뉴의 빌드 ID는 **`0b9198c-beta`** — 병합 커밋과 일치한다.
- 서비스 워커가 라이브 범위(`https://hyangdan2.github.io/AGPilot0007/beta/`)로 등록·제어되고, 캐시는 `film-studio-beta-precache-v2-…` 58 엔트리다. 배포된 `sw.js`는 `sw-beta-handover.js`를 import하고 현재 자산과 `index.html` revision을 프리캐시에 포함한다.
- 사진 진입·편집기 마운트 후 Depth 모드를 실행해 **`Ready`**까지 확인했다. 모델·ORT 요청은 모두 라이브 Beta 베이스 경로(`…/beta/models/…`, `…/beta/ort/1.31.1/…`)로만 나갔고 외부 CDN 요청은 없었다. 페이지 오류 0.
- 프로덕션 사이트(`/AGPilot0007/`)도 200으로 정상이며 기존 main 빌드를 그대로 게시한다.

롤백이 필요하면 beta를 `a9fac9e924dbcda55140091aba69584978478b8e`로 되돌려 재배포하면 된다.
