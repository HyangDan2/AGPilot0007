# WO-HF-01 Step 1 — 누끼(알파 매트) 자동 분할 제출 근거

- 담당: Q02 Optical/Local Engineer
- 브랜치: `feature/hf-01-matting` (base `bd26f4b`, Q01 계약 확장(recipe v10 유지, 선택 필드) `bccda0b` 병합 포함)
- 범위: **Step 1만** — 자동 피사체 분할(8비트 소프트 알파·에지 인식 고해상도 보정) + 알파 검사(100%/400%) + 실패 상태
  + **수동 add/subtract 보정(계약 확장 배선, recipe v10 유지, 1획당 undo 1엔트리)**.
  PSF/보케 연결, radial 기본값 제거, 프리뷰/익스포트 parity는 이번 단계에서 **건드리지 않았다**.
  `lensBlur` 플래너/렌더러는 수정하지 않았다(계약에는 Q01이 `matteAdd/matteErase` 선택 필드만 추가).
- 상태: Draft 제출 (main/beta 병합·배포 없음)

## 1. 모델 결정 메모 (Q00 승인 반영)

| 항목 | 값 |
|------|-----|
| 모델 | `birefnet-lite-512-fp16` — BiRefNet_lite 512px ONNX export (fp16 가중치, fp32 IO) |
| 업스트림 | https://huggingface.co/ZhengPeng7/BiRefNet_lite (MIT) |
| 핀 리비전 | `shozebDev/birefnet-lite-512-onnx@a1ef059c89d8982b4b5f801915024d8e2d55ea87` (2026-10-22) |
| 익스포트 근거 | transformers.js용 ONNX export, 512×512 고정 입력, fp16/fp32 출력이 PyTorch 대비 ≤3e-6, 그래프는 logits 출력 |
| 라이선스 | MIT (모델 카드·업스트림 모두 `license: mit`) — 상업용 허용, `THIRD_PARTY_NOTICES.md` 등재 |
| 가중치 크기 / SHA-256 | 98,451,949 B / `cdcc278ab17011c8507c83f368935527a7cde826dec4dff7f3dc6e18474f4a81` |
| 호스팅 | **same-origin**: `public/models/birefnet-lite-512-fp16.onnx` (GitHub 100 MiB 한도 내, Pages가 그대로 서빙) |
| 런타임 | onnxruntime-web 1.31.1 (WebGPU EP), **same-origin 자체 호스팅** `public/ort/1.31.1/ort.webgpu.min.mjs` — CDN 미사용, 프리웜/Auto 시에만 모듈 워커에서 지연 로드 |
| 양자화 | fp16 가중치 / fp32 입출력, 512×512 입력(비율 무시 스쿼시), ImageNet 정규화, logits→sigmoid |
| 캐시 | Cache Storage 키 `subject-matte-<sha 앞 12자>` + URL#sha, 크기+SHA-256 검증 통과분만 사용 |

- 가중치는 부팅/프리캐시에 포함되지 않는다. VitePWA `workbox.globIgnores`에 `models/**`를 추가했고, 산출물
  프리캐시 매니페스트에 가중치가 들어가지 않는 것을 확인했다. 요청은 렌즈 블러 패널 프리웜(또는 최초 Auto)에서만 발생한다.
- 세션 생성 전에 항상 `crypto.subtle` SHA-256을 다시 검증하며, 불일치 시 integrity 실패로 중단한다.
- 원본 HF URL은 문서/고지용 핀 리비전 URL로만 보관하고, 앱은 same-origin 복사본만 가져온다(무핀 URL fetch 없음).
- ORT 런타임 자산도 same-origin: `public/ort/1.31.1/ort.webgpu.min.mjs` + `ort-wasm-simd-threaded.asyncify.mjs/.wasm`
  (1.31.1 WebGPU 번들이 실제로 해석하는 쌍) + `LICENSE`. CDN 요청은 없다. `.mjs/.wasm`은 VitePWA `globPatterns`
  (`js,css,html,ico,png,svg,cube,json,txt`)에 없어 프리캐시에 포함되지 않는다(빌드 `sw.js`에서 `ort/1.31.1`·`birefnet`
  각 0건 확인). 워커는 세 파일을 Cache Storage `ort-web-1.31.1`에 캐시한 뒤 **캐시 바이트로 모듈을 blob import +
  `env.wasm.wasmBinary`로 wasm 주입**하므로 두 번째 사용은 네트워크 없이 동작한다. 크기·SHA-256은
  `THIRD_PARTY_NOTICES.md` 6항에 기록.

RMBG-1.4/2.0, MODNet(인물 전용 + 비상업) 등은 라이선스/범위 사유로 제외했다.

**프라이버시**: 추론은 브라우저 모듈 워커에서만 수행하며 사용자 픽셀은 업로드되지 않는다.

## 2. 프리웜 UX (Q00 승인안)

- 렌즈 블러 패널이 **사용자에게 처음 보이게 되는 순간**(데스크톱: 패널 표시 / 모바일: 시트에서 해당 섹션이
  뷰포트에 들어옴) `IntersectionObserver`가 발동하고, `requestIdleCallback(timeout 1500)`로 가중치 fetch +
  SHA 검증 + GPU 세션 생성 + 워밍업을 시작한다. 부팅 시에는 GPU probe조차 하지 않는다.
- `navigator.gpu.requestAdapter()` probe는 패널이 보인 뒤에만 수행한다. 어댑터가 없으면 모델 요청 0건 상태로
  `Auto subject needs WebGPU here. Paint the subject manually.` 메시지를 표시하고 Auto를 비활성화하며 기존 수동
  브러시 경로는 그대로 유지한다(E2E로 메시지·비활성·모델 요청 0건 검증).
- 로딩 중 표시: `Preparing model N%` + 진행 바, 1회성 크기 고지(`~94 MB` 다운로드/기기 캐시, OK로 닫으면
  localStorage에 기억), **Cancel** 버튼(워커 terminate, 부분 다운로드 폐기). 준비 전까지 Auto 비활성.
- 패널을 열지 않으면 모델 요청은 발생하지 않는다(모바일에서 패널 열기 전 모델 요청 0건 실측).

## 3. 알파 고해상도 보정 (Q00 필수 추가)

- 모델 출력 512² 8비트 알파를 **조인트 바이리랄 업샘플링**(3×3 탭, 컬러 LUT + 공간 가우시안)으로 편집기
  작업 해상도(프리뷰, 긴 변 ≤2048)까지 보정한다. 가이드는 프리뷰 RGBA, 저해상 가이드는 모델 입력과 동일한
  스쿼시 512 매핑이라 색 정합이 맞는다. 단순 bilinear와 달리 색 경계를 넘나드는 알파를 섞지 않아 머리카락/
  털 경계가 4작업픽셀 폭으로 번지지 않는다.
- 구현: `src/engine/optical/matteRefine.ts` (순수 함수, 워커에서 실행). 내부 평탄 영역은 9탭 값이 동일하면
  즉시 확정하는 고속 경로. 출력은 8비트 정수이며 동일 입력에 대해 결정적이다.
- 실측 보정 비용: 1024px 프리뷰 기준 **0.03–0.07 s**(12장), 1200×900 기준 0.06 s, 실사 20.5MP 사진의
  작업 해상도 2048×1441(2.95M px) 기준 **0.10–0.16 s** — 추론(2.4–3.2 s) 대비 5% 미만이다.
- 실사 ≥12MP 보정 전/후 비교(진단 렌더, 앱 캡처 아님): 같은 512 모델 알파를 bilinear와 조인트 바이리랄로
  각각 업샘플해 가이드에 합성한 480×480 1:1 크롭 — `docs/phase1/qa-evidence/hf01/diagnostic/`. 알파 경계
  그라디언트 합이 흑발 **124k→334k(2.7×)**, 털 **229k→397k(1.7×)** 로 증가했고, 크롭에서 bilinear는 잔머리/
  수염 끝이 회색으로 번지는 반면 refined는 가는 스트랜드가 유지된다. 측정 스크립트는 `.private/q02-verify/
  refine-compare.mjs`(미커밋).
- 단위 테스트: `tests/matte-refine.test.ts` — 가이드 경계에서 bilinear(중간값 60–220)와 달리 refined는 경계 1픽셀
  안에서 0→255로 붙고, 중간값 픽셀 수가 bilinear보다 적음 / 평탄 영역 보존 / 8비트·크기 / 결정성 / 버퍼 검증.
- 400% 검사는 인스펙터 캔버스가 작업 해상도 알파를 그대로 그린다(캡션 `W×H refined alpha · 512² model matte`).
  익스포트 패리티(원본 24MP 타일 보정)는 Step 1 범위 밖이며 후속 단계 과제로 남긴다.

## 4. 수동 보정 (recipe v10 선택 필드)

- 합성식은 계약 그대로 **composed = clamp(auto + added − erased)** 이며, 512 해상도에서 합성한 뒤 **같은 조인트
  바이리랄 보정을 재적용**해 작업 해상도 알파를 갱신한다(추론 재실행 없음).
- 배선: Q01(`bccda0b`)이 `LensBlurState.matteAdd/matteErase`, Viewport 오버레이(Focus→add, Defocus/Eraser→erase,
  `lens-matte-add`/`lens-matte-erase` 마스크), 스트로크당 undo 1엔트리(`onDragStart` setLensBlur({},false) /
  `onDragEnd` setLensBlur({},true))를 제공. Q02는 `LensBlurPanel`에서 `strokeCoverage`(512) +
  `composeMatteAlpha` + 워커 `refine` 요청으로 합성·재보정하고, MatteInspector에 스트로크 수를 표시한다.
- 프레임마다 커밋되는 스트로크를 150 ms 디바운스로 모아 재보정 1회. 재보정 비용은 §3의 자동 경로와 동일한
  0.03–0.07 s이며 추론은 다시 하지 않는다. 합성 결과도 8비트 정수·결정적이다.
- E2E(데스크톱): Focus 스트로크 1획 → `1 refinement stroke` 표시 + 알파 digest 변화 → **Ctrl/Cmd+Z 1회**로
  스트로크 제거 + digest가 자동 알파 원본과 **완전 동일**하게 복원(§7).
- 실제 UI 보정 전/후 증거(데스크톱 1440): **fur-animal-01** 흰 천 유령 Eraser **2획**(soft 6.58%→5.57%),
  **object-04** 뒤쪽 다리 끝 Focus **1획**(6.11%→6.20%), **object-02** 자동 빈 알파(0.0%, clear 100%) →
  Focus **11획** 수동 페인트 폴백(alphaSum 0→34.8M, soft 0→25.7%). obj-02는 폴백 동작 증명이며 자동 품질
  판정은 실패 유지. 캡처 목록·원시값은 §6과 `manual/meta.json`.
- 스트로크당 undo 1엔트리 실측(동일 좌표 재생, 데스크톱 1440): fur 2획 → Ctrl/Cmd+Z 2회로 digest
  `c376acf0 → d124dfa9 → d46292ab`(자동 원복), obj-04 1획 → 1회로 `e2a93c2f → 979fdd45`(자동 원복).
  obj-02 11획도 11회 undo로 자동 알파(df8c9dc5)까지 복원된다(`manual/meta.json`의 `undo.digests`).
- **저장 범위(영속 아님)**: 자동 매트 알파는 `maskUiStore` 메모리의 **재생성 가능한 래스터**다. 레시피(v10)에는
  Focus/Defocus/Eraser 스트로크(`matteAdd/matteErase`)만 실린다. 따라서 페이지 재로드, 다른 사진으로 전환,
  프로젝트 재열기에서는 자동 베이스가 없고 **Auto 재실행 전까지 512 베이스 알파·합성 결과가 표시되지 않는다**.
  반대로 같은 세션에서 패널을 닫았다 열면 메모리 상태가 유지된다. 수동 스트로크는 베이스 없이도 그 자체로
  paint-only 합성이 가능하지만, 이 패널은 자동 베이스가 있을 때만 합성 표시를 갱신한다.

## 5. 측정 (Apple Silicon, Chromium + Metal WebGPU, 실제 앱 dev server)

측정 스크립트: `.private/q02-verify/prewarm-timing.mjs` (데스크톱/모바일을 별도 브라우저 프로세스로 실행 — ORT
WebGPU 세션 2개 동시 상주 시 서로 절반 속도가 되는 간섭 회피).

| 구간 | 데스크톱 1440×900 | 모바일 390×844 (Pixel 7 에뮬레이션) |
|------|------------------|-------------------------------------|
| 부팅 시 모델 요청 | 0건 | 0건 (패널 열기 전에도 0건) |
| 패널 열림 → `Model ready` (로컬 same-origin, 콜드 캐시) | 7.92 s | 7.67 s |
| 패널 열림 → `Model ready` (가중치 캐시) | 7.14 s | 7.25 s |
| **Auto 클릭 → 알파 Ready** (프리웜 완료 후) | **2.62 s** | **2.67 s** |
| 추론만 | 2.51 s | 2.61 s |
| 알파 보정(refine)만 | 0.06 s | 0.06 s |

- 위 콜드 수치는 **로컬 dev server** 기준이라 98 MB 전송이 사실상 무료다. Pages 첫 실행은 네트워크 전송이
  더해지며 Q00 지침대로 **첫 실행 한정** 추정치로만 표기한다: 데스크톱 ≈10 s, 모바일 12–25 s **(ESTIMATE,
  실기기 미검증)**. 캐시 이후에는 위 표 값이 상한이다.
- 프리웜 도입으로 "캐시 후 첫 자동 분할 ≤3 s" 예산이 **PASS(2.62 s)**로 바뀌었다(직전 제출은 9.4 s FAIL —
  세션 생성+워밍업이 클릭 경로에 있었음).
- 동일 입력 → 동일 출력: 1200×900 refined 알파 SHA-256 접두 `626351fc6b2c5651`이 재생성 간 동일(E2E 재생성
  비교도 통과). 8비트 정수 출력 유지.
- 힙: 렌더러 JS 힙 증가 ≤약 20 MB(CDP), ORT 세션 자체는 주 스레드 프로토타입 측정 112.1 MB. 보정은 가이드
  프리뷰 + 출력 알파(작업 해상도 1~4 MB급)만 추가한다. 모바일 실기기 힙은 여전히 **미검증**.

## 6. 품질 세트 (합성 12장 + 실사 2장, 실제 UI 경유)

합성 12장은 ImageGen으로 만든 실사풍 테스트 사진(인물 머리카락 4 / 털 동물 4 / 복잡한 윤곽 물체 4)이다.
실사 2장은 Wikimedia Commons **CC0** 사진 — 인물 긴 흑발 5400×3800(20.5 MP, Clem Onojeghuo)과
긴 백색 털 고양이 5184×3456(17.9 MP, jasminerebecca42) — 이며, 원본·출처·라이선스·SHA-256은
`docs/phase1/qa-evidence/hf01/real/` 와 `REAL_PHOTO_SOURCES.md`에 있다. 각 장을 실제 앱에 로드해 프리웜 후
UI "Auto subject"로 분할하고, **소스 해상도** 누끼 PNG(refined 알파는 편집기 작업 해상도 ≤2048)와 알파
100%/400%/에지 400% 스크린샷을 저장했다. 케이스당 6장(1440 / 390 / 누끼 / 누끼 100% / 에지 100% /
에지 400%) — 합성 72장 + 실사 12장 = **84장**.

| # | 파일 | 구분 | 분류 | 소프트 에지 | 추론·보정 | 작업 해상도 | 판정 |
|---|------|------|------|------------|----------|------------|------|
| 1 | person-hair-01 | 합성 | 인물(바람에 날리는 금발) | 9.8% | 2.56 s · 0.07 s | 1024×1280 | 사용 가능 — 잔머리 스트랜드 보존; 초록 프린지 관찰 |
| 2 | person-hair-02 | 합성 | 인물(아프로/수염) | 10.0% | 2.41 s · 0.07 s | 1024×1280 | **교정 필요** — 아프로 뒤 회색 배경 잔상(≤2px halo 초과), 초록 프린지 |
| 3 | person-hair-03 | 합성 | 인물(긴 흑발) | 5.2% | 2.43 s · 0.06 s | 1024×1280 | **교정 필요** — 흰 배경 베일 잔상(≤2px halo 초과) |
| 4 | person-hair-04 | 합성 | 인물(앞머리) | 3.7% | 2.57 s · 0.06 s | 1024×1280 | 사용 가능 — 초록 프린지 관찰 |
| 5 | fur-animal-01 | 합성 | 고양이(긴 털) | 6.6% | 2.49 s · 0.05 s | 1024×1024 | 교정 ≤2획 — 흰 배경 천 조각이 유령으로 남음(지우기) |
| 6 | fur-animal-02 | 합성 | 개(곱슬 털) | 4.7% | 2.45 s · 0.04 s | 1024×1024 | 사용 가능 — 주황/적색 프린지 관찰 |
| 7 | fur-animal-03 | 합성 | 개(흰 털) | 5.6% | 2.49 s · 0.04 s | 1024×1024 | 사용 가능 — 가장 깨끗함 |
| 8 | fur-animal-04 | 합성 | 토끼 | 3.7% | 2.53 s · 0.04 s | 1024×1024 | 사용 가능 — 가장 깨끗함 |
| 9 | object-01 | 합성 | 자전거(스포크/프레임) | 10.3% | 2.55 s · 0.03 s | 1024×768 | 사용 가능 — 가장 깨끗함 |
| 10 | object-02 | 합성 | 화분 식물(잎 윤곽) | 0.0% | 2.55 s · 0.03 s | 1024×768 | **실패** — 알파 전체 0(빈 결과). 수동 페인트 폴백 |
| 11 | object-03 | 합성 | 마른 꽃(가는 줄기) | 8.7% | 2.44 s · 0.03 s | 1024×768 | 사용 가능 — 상단 배경 부유물 관찰 |
| 12 | object-04 | 합성 | 의자(가는 다리) | 6.1% | 2.54 s · 0.03 s | 1024×768 | 교정 ≤2획 — 뒤쪽 다리 하단 유실(추가); 프린지 없음 |
| 13 | real-hair-01 | **실사(CC0, 20.5 MP)** | 인물(긴 흑발·어두운 배경) | 2.7% | 2.45–3.22 s · 0.13–0.16 s | 2048×1441 | 사용 가능 — 400%에서 가는 흑발 스트랜드 보존, 프린지 미관찰 |
| 14 | real-fur-01 | **실사(CC0, 17.9 MP)** | 고양이(긴 백색 털·수염) | 6.8% | 2.59 s · 0.12 s | 2048×1365 | 사용 가능 — 400%에서 수염·털 끝 보존, 프린지 미관찰 |

집계(≤2px halo·프린지 기준, Q00 판정 반영): **교정 없이 사용 가능 9/14**(합성 7/12 + 실사 2/2).
≤2획 교정으로 사용 가능 2장(fur-animal-01, object-04)을 포함하면 **11/14**(합성 9/12, 목표 ≥8 충족).
≤2px halo 초과로 교정 필요 2장(person-hair-02, person-hair-03), 모델 실패 1장(object-02).

실사 click→ready 3회 배열(run별 페이지 리로드, 데스크톱 1440): 20.5MP 머리카락 **2998/3012/3075 ms**
(중앙값 3012, 최악 3075, 추론 2.46–2.53 s · 보정 0.13 s), 17.9MP 털 **2978/2982/2993 ms**(중앙값 2982, 최악
2993, 추론 2.36–2.48 s · 보정 0.13–0.14 s). 모바일 390 에뮬레이션: 머리카락 3001/3034/3045 ms, 털
2925/2987/2989 ms. Q00 예산(12MP+ 중앙값 ≤3.5 s · 최악 ≤4 s) 대비 **PASS** — 두 장 모두 최악값이 3.1 s 이내다.
(초기 단일 측정에서 백그라운드 부하로 3.5–3.7 s가 나온 적이 있어, 배열 전체를 `real-meta.json`에 보존한다.)

증거 경로 — **실제 앱 원본 PNG 캡처**(리사이즈/보정/메타스트립 없음), 카테고리-케이스 이름:

- `docs/phase1/qa-evidence/hf01/<category>-<NN>-1440.png` — 데스크톱 1440×900 앱 화면
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-390.png` — 모바일 390×844 앱 화면(시트 열림)
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-cutout.png` — 소스 해상도 누끼(투명 PNG; 작업 해상도 refined
  알파를 소스 해상도로 합성 — 12 MP+ 원본의 알파 자체는 ≤2048 작업 해상도 기준)
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-cutout-100.png` — 체커보드 위 누끼 100%
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-edges-100.png` / `-edges-400.png` — 소프트 에지 오버레이 100%/400%
- `docs/phase1/qa-evidence/hf01/interim/` — PO 조기 검수용 2케이스 배치(refined 알파로 재캡처)
- `docs/phase1/qa-evidence/hf01/real/real-*-01-source.jpg` + `REAL_PHOTO_SOURCES.md` — 실사 원본(CC0)·출처·SHA-256
- `docs/phase1/qa-evidence/hf01/diagnostic/` — 실사 bilinear vs refined 1:1 경계 크롭(**진단 렌더**, 앱 캡처 아님)
  + `refine-compare-meta.json`(크롭 좌표, refine ms, 그라디언트/중간값 계측)
- `docs/phase1/qa-evidence/hf01/manual/<case>-correct-{before,after}[-clean]-1440.png` — 수동 보정 전/후 **실제 UI 캡처**
  (`-after`는 스트로크 캡슐 표시 상태, `-clean`은 Paint 해제 후 보정 결과만)
- `docs/phase1/qa-evidence/hf01/manual/...-correct-{before,after}-{edges-100,cutout-100}.png` — MatteInspector 뷰포트,
  `...-correct-{before,after}-cutout.png` — 보정 반영 소스 해상도 합성 누끼
- `docs/phase1/qa-evidence/hf01/manual/meta.json` — 보정 케이스 원시값(스트로크 수·브러시 반경·알파 통계·digest,
  스트로크별 undo digest와 자동 알파 복원 여부)
- `docs/phase1/hf-01-matte/quality-meta.json` — 합성 12장 원시 측정값
- `docs/phase1/hf-01-matte/real-meta.json` — 실사 2장 원시 측정값(원본/작업 해상도, infer·refine, soft edge,
  데스크톱/모바일 3회 `runs[]` 배열과 중앙값/최악 요약)

400% 캡처는 인스펙터가 **refined 알파의 소프트 에지 무게중심**으로 자동 스크롤한 상태를 그대로 저장한다.

## 7. 게이트

- `npx tsc --noEmit` → 0
- 유닛 34 PASS(마스킹 관련): `tests/subject-matte.test.ts`(12) + `tests/matte-refine.test.ts`(4)
  + `tests/matte-model.test.ts`(8) + `tests/matte-inference.test.ts`(7, same-origin ORT 경로 포함)
  + `tests/matte-client.test.ts`(3, refine 왕복)
- 전체 프로젝트 유닛: 69 파일 595 PASS / 19 skip (Q01 계약·`lensBlurHistory` 테스트 포함, 병합 후 재실행)
- E2E:
  - `tests/e2e/lens-matte-app.spec.ts` — `chromium-webgpu`(1440×900) PASS ×2:
    (a) 프리웜 대기 → Auto → refined 알파(>512×512) 검사 → 100/400/에지 → 재생성 SHA 동일 → Clear;
    (b) Focus 스트로크 1획 → `1 refinement stroke` + 알파 digest 변화 → Ctrl/Cmd+Z 1회로 스트로크 제거 +
    digest가 자동 알파와 동일 복원.
    `mobile-chromium-webgpu`(390×844) PASS(auto) / skip(수동 스트로크는 모바일 시트가 캔버스를 가려 데스크톱 전용).
  - `tests/e2e/lens-matte-fallback.spec.ts` — `chromium`·`mobile-chromium`(WebGPU 없음) PASS: 명확한 수동 경로
    메시지, Auto 비활성, 크기 고지/Cancel 미표시, 모델/ORT 요청 0건, Paint subject 활성. WebGPU 프로젝트에서는 skip.
    (모바일은 프리웜 규칙상 GPU probe가 섹션 가시 후 시작되므로 테스트가 섹션으로 스크롤한다.)
  - 기존 프로젝트 설정은 변경하지 않고 WebGPU 프로젝트만 추가했다.
- `npx vite build` OK — 진입 청크 **740,480 B raw / 209,276 B gzip**(68ce68b 기준 734,739/207,417 대비 +5,741/+1,859,
  수동 보정·ORT 경로 코드분), ORT URL 문자열은 워커 청크(12,602 B)에 위치, 부팅 시 ORT·모델 요청 0건(E2E).
  precache 54 entries — `dist/sw.js`에 `birefnet` 0건·`ort/1.31.1` 0건(가중치/런타임 프리캐시 제외).
- 오프라인 재사용(프로덕션 preview 실측): 온라인 프리웜 후 오프라인 새로고침 → `Model ready`, 자산 요청 0건(§8-3).
- 실행: `E2E_PORT=5273 PW_REUSE_SERVER=1 PW_PROJECT=chromium-webgpu,mobile-chromium-webgpu npx playwright test tests/e2e/lens-matte-app.spec.ts`

## 8. 이번 단계에서 하지 않은 것 / 후속 단계

1. **수동 add/subtract 교정 — Step 1 완료** (Q01 계약 확장 `bccda0b` 병합, recipe 스키마 v10 유지). Focus/Defocus/Eraser 스트로크가
   `matteAdd/matteErase`에 쌓이고, 512 합성(clamp(auto+added−erased)) 후 재보정되어 알파/프리뷰에 반영된다.
   스트로크당 undo 1엔트리는 Viewport 커밋 훅으로 동작(데스크톱 E2E 검증). 남은 후속:
   - 보정 스트로크는 **매트 표시 전용**이다. 렌즈 블러 플래너에 매트를 연결하는 PSF 단계에서 `subjectMask` 대체/합성
     경로를 정해야 한다(이번 단계 범위 밖).
   - 익스포트 알파는 여전히 자동 결과 기준이며, 수동 보정 반영은 프리뷰/익스포트 parity 단계 과제다.
2. **PSF/보케 연결 없음** — radial 기본값/플래너/렌더러 그대로.
3. **onnxruntime-web 로딩 정책 — 자체 호스팅 + 오프라인 재사용 검증 완료** (CDN 미사용). `public/ort/1.31.1/`의
   pinned 자산을 워커에서 지연 로드하며 부팅 요청은 그대로 0건. 가중치(Cache Storage `subject-matte-…`)와 ORT
   자산(Cache Storage `ort-web-1.31.1`, 3개)을 모두 캐시하므로 재사용은 오프라인에서도 된다.
   - 검증(프로덕션 `vite preview`, 실제 Chromium+Metal): 온라인 1회 프리웜 → `Model ready`, 이후
     `context.setOffline(true)` + 새로고침(서비스 워커가 앱 서빙) → 프리웜이 **`Model ready` 도달, 자산 요청 0건**.
     캐시 상태: `workbox-precache…: 54, ort-web-1.31.1: 3, subject-matte-…: 1`.
   - 스크립트: `.private/q02-verify/offline-ort.mjs` (컨피덴셜, 미커밋).
4. **실기기 성능·힙** — 모바일 수치는 390 뷰포트 에뮬레이션이다. 첫 실행 네트워크 포함 실기기 재측정이 필요하다.
5. **익스포트 해상도 보정** — refined 알파는 편집기 작업 해상도(≤2048) 기준이다. 원본 24MP 익스포트용
   타일/멀티스케일 보정은 프리뷰/익스포트 parity 단계 과제다.
6. object-02(실내 화분) 실패 케이스는 모델 한계로 남긴다. 실패 시 UI는 명확한 실패 상태를 보이고 수동 페인트를
   폴백으로 안내한다.
## WO-HF-01.1 후속 (2026-11-29) — 검수 갤러리

`feature/hf-01-matting-refinement`에서 후처리 클린업과 피사체 크롭 재추론을 추가했다. 상세 검수
자료(20케이스 지표·확대 비교·수동 교정 캡처·기각된 대안)는 [docs/qa/hf01_1/README.md](../../qa/hf01_1/README.md).

- 512 그리드 **억제 전용** 클린업(`matteCleanup.ts`): 백드롭 색·구조·불확실성 3중 게이트 + 소프트 플로어.
  어떤 픽셀에서도 알파를 올리지 않아 피복 손실이 ≤0.25%p다.
- 자동 결과 피복이 0.4% 미만이면 **피사체 크롭 재추론**(중앙 0.60 → 모서리 4장, 최대 5회, 프레임 그리드 max 병합).
  `object-02`가 0 → 3.05%로 복구됐다. 얇은 잎 실패는 완전히 해결되지 않는다(모델 512 해상도 한계).
- 업샘플(`matteRefine.ts`)은 9151d7e 그대로다. Guided filter·색선 기반 알파·전역 바이리랄을 실측 비교해
  대부분 케이스에서 악화되어 기각했다 — 갤러리 §9.
- Matte 섹션에 Undo/Redo 버튼과 `crop retry ×N` 표기를 추가했다(스트로크 1획 = Undo 1단계).
- 검사: `tests/matte-cleanup.test.ts`(5) + `tests/subject-matte.test.ts` 재시도 3건.
