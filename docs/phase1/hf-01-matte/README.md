# WO-HF-01 Step 1 — 누끼(알파 매트) 자동 분할 제출 근거

- 담당: Q02 Optical/Local Engineer
- 브랜치: `feature/hf-01-matting` (base `bd26f4b`)
- 범위: **Step 1만** — 자동 피사체 분할(8비트 소프트 알파·에지 인식 고해상도 보정) + 알파 검사(100%/400%) + 실패 상태.
  PSF/보케 연결, radial 기본값 제거, 프리뷰/익스포트 parity는 이번 단계에서 **건드리지 않았다**.
  `lensBlur` 플래너/렌더러/계약 파일은 수정하지 않았다.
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
| 런타임 | onnxruntime-web 1.31.1 (WebGPU EP), `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs`에서 지연 로드(버전 고정 URL) |
| 양자화 | fp16 가중치 / fp32 입출력, 512×512 입력(비율 무시 스쿼시), ImageNet 정규화, logits→sigmoid |
| 캐시 | Cache Storage 키 `subject-matte-<sha 앞 12자>` + URL#sha, 크기+SHA-256 검증 통과분만 사용 |

- 가중치는 부팅/프리캐시에 포함되지 않는다. VitePWA `workbox.globIgnores`에 `models/**`를 추가했고, 산출물
  프리캐시 매니페스트에 가중치가 들어가지 않는 것을 확인했다. 요청은 렌즈 블러 패널 프리웜(또는 최초 Auto)에서만 발생한다.
- 세션 생성 전에 항상 `crypto.subtle` SHA-256을 다시 검증하며, 불일치 시 integrity 실패로 중단한다.
- 원본 HF URL은 문서/고지용 핀 리비전 URL로만 보관하고, 앱은 same-origin 복사본만 가져온다(무핀 URL fetch 없음).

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
- 실측 보정 비용: 1024px 프리뷰 기준 **0.03–0.07 s**(12장), 1200×900 기준 0.06 s — 추론(2.4–2.6 s) 대비 무시 가능.
- 단위 테스트: `tests/matte-refine.test.ts` — 가이드 경계에서 bilinear(중간값 60–220)와 달리 refined는 경계 1픽셀
  안에서 0→255로 붙고, 중간값 픽셀 수가 bilinear보다 적음 / 평탄 영역 보존 / 8비트·크기 / 결정성 / 버퍼 검증.
- 400% 검사는 인스펙터 캔버스가 작업 해상도 알파를 그대로 그린다(캡션 `W×H refined alpha · 512² model matte`).
  익스포트 패리티(원본 24MP 타일 보정)는 Step 1 범위 밖이며 후속 단계 과제로 남긴다.

## 4. 측정 (Apple Silicon, Chromium + Metal WebGPU, 실제 앱 dev server)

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

## 5. 품질 세트 (12장, 실제 UI 경유)

ImageGen으로 만든 실사풍 테스트 사진 12장(인물 머리카락 4 / 털 동물 4 / 복잡한 윤곽 물체 4). 각 장을 실제 앱에
로드해 프리웜 후 UI "Auto subject"로 분할하고, 전해상도 누끼 PNG와 알파 100%/400%/에지 400% 스크린샷을 저장했다.

| # | 파일 | 분류 | 소프트 에지 | 추론·보정 | 작업 해상도 | 판정 |
|---|------|------|------------|----------|------------|------|
| 1 | person-hair-01 | 인물(바람에 날리는 금발) | 9.8% | 2.56 s · 0.07 s | 1024×1280 | 사용 가능 — 잔머리 스트랜드 보존 |
| 2 | person-hair-02 | 인물(아프로/수염) | 10.0% | 2.41 s · 0.07 s | 1024×1280 | 사용 가능 |
| 3 | person-hair-03 | 인물(긴 흑발) | 5.2% | 2.43 s · 0.06 s | 1024×1280 | 사용 가능 |
| 4 | person-hair-04 | 인물(앞머리) | 3.7% | 2.57 s · 0.06 s | 1024×1280 | 사용 가능 |
| 5 | fur-animal-01 | 고양이(긴 털) | 6.6% | 2.49 s · 0.05 s | 1024×1024 | 교정 ≤2획 — 배경 천 조각이 유령으로 남음(지우기) |
| 6 | fur-animal-02 | 개(곱슬 털) | 4.7% | 2.45 s · 0.04 s | 1024×1024 | 사용 가능 |
| 7 | fur-animal-03 | 개(흰 털) | 5.6% | 2.49 s · 0.04 s | 1024×1024 | 사용 가능 |
| 8 | fur-animal-04 | 토끼 | 3.7% | 2.53 s · 0.04 s | 1024×1024 | 사용 가능 |
| 9 | object-01 | 자전거(스포크/프레임) | 10.3% | 2.55 s · 0.03 s | 1024×768 | 사용 가능 |
| 10 | object-02 | 화분 식물(잎 윤곽) | 0.0% | 2.55 s · 0.03 s | 1024×768 | **실패** — 알파 전체 0(빈 결과). 수동 페인트 폴백 |
| 11 | object-03 | 마른 꽃(가는 줄기) | 8.7% | 2.44 s · 0.03 s | 1024×768 | 사용 가능 |
| 12 | object-04 | 의자(가는 다리) | 6.1% | 2.54 s · 0.03 s | 1024×768 | 교정 ≤2획 — 뒤쪽 다리 하단 유실(추가) |

집계: **사용 가능 9/12 (목표 ≥8 충족)**, 2획 이내 교정 2장, 실패 1장(object-02).

증거 경로 — **실제 앱 원본 PNG 캡처**(리사이즈/보정/메타스트립 없음), 카테고리-케이스 이름:

- `docs/phase1/qa-evidence/hf01/<category>-<NN>-1440.png` — 데스크톱 1440×900 앱 화면
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-390.png` — 모바일 390×844 앱 화면(시트 열림)
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-cutout.png` — 원본 해상도 누끼(투명 PNG, refined 알파 업스케일)
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-cutout-100.png` — 체커보드 위 누끼 100%
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-edges-100.png` / `-edges-400.png` — 소프트 에지 오버레이 100%/400%
- `docs/phase1/qa-evidence/hf01/interim/` — PO 조기 검수용 2케이스 배치(refined 알파로 재캡처)
- `docs/phase1/hf-01-matte/quality-meta.json` — 위 표의 원시 측정값

400% 캡처는 인스펙터가 **refined 알파의 소프트 에지 무게중심**으로 자동 스크롤한 상태를 그대로 저장한다.

## 6. 게이트

- `npx tsc --noEmit` → 0
- 유닛 29 PASS: `tests/subject-matte.test.ts`(12) + `tests/matte-refine.test.ts`(4) + `tests/matte-model.test.ts`(8)
  + `tests/matte-inference.test.ts`(5)
- E2E:
  - `tests/e2e/lens-matte-app.spec.ts` — `chromium-webgpu`(1440×900) PASS, `mobile-chromium-webgpu`(390×844) PASS.
    프리웜 대기 → Auto → refined 알파(>512×512) 검사 → 100/400/에지 → 재생성 SHA 동일 → Clear.
  - `tests/e2e/lens-matte-fallback.spec.ts` — 기본 `chromium`(WebGPU 없음) PASS: 명확한 수동 경로 메시지,
    Auto 비활성, 크기 고지/Cancel 미표시, 모델 요청 0건, Paint subject 활성. WebGPU가 있는 프로젝트에서는 skip.
  - 기존 프로젝트 설정은 변경하지 않고 WebGPU 프로젝트만 추가했다.
- 실행: `E2E_PORT=5273 PW_REUSE_SERVER=1 PW_PROJECT=chromium-webgpu,mobile-chromium-webgpu npx playwright test tests/e2e/lens-matte-app.spec.ts`

## 7. 이번 단계에서 하지 않은 것 / Q01 요청

1. **수동 add/subtract 교정 UI 미구현** — 엔진 합성(`composeMatteAlpha(base, add, erase)`)과 `maskUiStore`
   상태(matting/refine, refined 알파 + `matteLowAlpha` 512 베이스 보관)는 준비됐지만, 실제 브러시 입력은 Q01
   소유 파일 배선이 필요하다:
   - 계약 v11(제안): `LensBlurState`에 선택 필드 `matteAdd?: MaskData[] | null`, `matteErase?: MaskData[] | null`
     추가 + normalize/validate. 플래너는 이 필드를 무시해야 한다.
   - `Viewport.tsx`의 `LensBlurOverlay`에 `matteAdd/matteErase` + 콜백을 전달해 기존 Focus/Defocus/Eraser
     브러시 모델을 재사용. 스트로크당 undo 1엔트리는 editorStore 히스토리 배선 필요.
   - 수동 스트로크 합성은 `matteLowAlpha`(512)에서 수행하고 refined 단계를 재적용하는 경로로 연결한다.
2. **PSF/보케 연결 없음** — radial 기본값/플래너/렌더러 그대로.
3. **onnxruntime-web 로딩 정책** — 핀 고정 jsDelivr CDN에서 지연 로드(부팅 요청 불변). 로컬 벤더링 여부는
   Q01/Q00 승인 사항. 오프라인 동작은 미지원(캐시 후 가중치/모델은 로컬).
4. **실기기 성능·힙** — 모바일 수치는 390 뷰포트 에뮬레이션이다. 첫 실행 네트워크 포함 실기기 재측정이 필요하다.
5. **익스포트 해상도 보정** — refined 알파는 편집기 작업 해상도(≤2048) 기준이다. 원본 24MP 익스포트용
   타일/멀티스케일 보정은 프리뷰/익스포트 parity 단계 과제다.
6. object-02(실내 화분) 실패 케이스는 모델 한계로 남긴다. 실패 시 UI는 명확한 실패 상태를 보이고 수동 페인트를
   폴백으로 안내한다.