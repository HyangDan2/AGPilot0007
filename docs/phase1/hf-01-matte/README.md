# WO-HF-01 Step 1 — 누끼(알파 매트) 자동 분할 제출 근거

- 담당: Q02 Optical/Local Engineer
- 브랜치: `feature/hf-01-matting` (base `bd26f4b`)
- 범위: **Step 1만** — 자동 피사체 분할(8비트 소프트 알파) + 알파 검사(100%/400%) + 실패 상태.
  PSF/보케 연결, radial 기본값 제거, 프리뷰/익스포트 parity는 이번 단계에서 **건드리지 않았다**.
  `lensBlur` 플래너/렌더러/계약 파일은 수정하지 않았다.
- 상태: Draft 제출 (main/beta 병합·배포 없음)

## 1. 모델 결정 메모 (재확인)

| 항목 | 값 |
|------|-----|
| 모델 | `birefnet-lite-512-fp16` — BiRefNet_lite 512px ONNX export (fp16 가중치, fp32 IO) |
| 출처 | https://huggingface.co/shozebDev/birefnet-lite-512-onnx `onnx/model_fp16.onnx` |
| 업스트림 | https://github.com/ZhengPeng7/BiRefNet_lite |
| 라이선스 | MIT (모델 저장소 README `license: mit`, 업스트림 MIT) — 상업용 허용 |
| 가중치 크기 / SHA-256 | 98,451,949 B / `cdcc278ab17011c8507c83f368935527a7cde826dec4dff7f3dc6e18474f4a81` |
| 런타임 | onnxruntime-web 1.31.1 (WebGPU EP), `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs`에서 지연 로드 |
| 양자화 | fp16 가중치 / fp32 입출력, 512×512 입력, ImageNet 정규화, logits→sigmoid |
| 캐시 | Cache Storage 키 `subject-matte-<sha 앞 12자>`, 크기+SHA-256 검증 통과분만 사용 |

RMBG-1.4/2.0, MODNet(인물 전용 + 비상업) 등은 라이선스/범위 사유로 제외했다.

**프라이버시**: 추론은 브라우저 모듈 워커에서만 수행한다. 네트워크로 나가는 것은 모델 가중치 다운로드뿐이며
사용자 픽셀은 업로드되지 않는다. 앱 부팅 시 새 요청은 없다 — 모델/런타임은 "Auto subject" 최초 사용 시에만
불러오고, 이후 로컬 캐시로 재사용한다.

## 2. 측정 (이 머신: Apple Silicon, Chromium + Metal WebGPU)

측정 방법: 실제 앱(dev server)에서 UI "Auto subject" 클릭 → 상태 `Ready`까지 wall clock. 추론 시간은 워커가
보고한 `inferMs`(세션 run만). 콜드 측정은 새 브라우저 컨텍스트(= Cache Storage 비어 있음) 사용.

| 단계 | 데스크톱 1440×900 | 모바일 390×844 (Pixel 7 에뮬레이션) |
|------|------------------|-------------------------------------|
| 최초 클릭 (가중치 다운로드+검증+세션생성+워밍업+추론) | 14.49 s | 13.98 s |
| 가중치 캐시 후 첫 클릭 (세션생성+워밍업+추론) | **9.39 s** | **9.42 s** |
| 워밍 클릭→Ready (세션 유지) | 2.91 s | 2.90 s |
| 추론만 (12장 세트, 워밍) | 2.33–2.66 s | 2.35–2.48 s |

예산 판정:

| 예산 | 결과 |
|------|------|
| 캐시 후 첫 자동 분할 ≤3 s (데스크톱) | **FAIL 9.4 s** — `createMs 4.6 s + warmup 2.2 s`가 지배. 워밍 클릭은 2.9 s로 PASS |
| 모바일 ≤8 s | **FAIL 9.4 s**(에뮬레이션) — 동일 원인 |
| 피크 추가 힙 ≤200 MB (데스크톱) | PASS 추정 — 앱 렌더러 JS 힙 증가 ≤약 20 MB(CDP), ORT 세션 자체는 주 스레드 프로토타입에서 JS 힙 112.1 MB(기준 2.2 MB, +110 MB) 측정 |
| 피크 추가 힙 ≤150 MB (모바일) | **미검증** — 실기기 측정 필요(에뮬레이션 수치만 존재) |
| 동일 입력 → 동일 출력 | PASS — 알파 SHA-256 접두 `f81c9b8e7b202bc6`가 세션/반복 간 동일, E2E 재생성 비교 통과 |

> `matte-timing`(패널 우측 "2.4 s · 94 MB")의 94 MB는 **모델 가중치 크기**(98,451,949 B)이지 힙이 아니다.
> 워커 힙/GPU 메모리는 CDP page metrics에 노출되지 않아, 위 힙 수치는 렌더러 힙과 프로토타입 측정값을 병기했다.

예산 미달 원인은 모델 추론이 아니라 매 페이지 로드 후 GPU 세션 재생성(4.6 s)+워밍업(2.2 s)이다.
`PREWARM_ON_PANEL_OPEN` 플래그(현재 `false`, Q00 판정 대기)를 켜면 패널을 여는 동안 세션을 만들어
첫 클릭을 ≈3 s로 맞출 수 있다. Q00 판정 전에는 문자 그대로의 lazy 정책을 유지한다.

## 3. 품질 세트 (12장, 실제 UI 경유)

ImageGen으로 만든 실사풍 테스트 사진 12장(인물 머리카락 4 / 털 동물 4 / 복잡한 윤곽 물체 4). 각 장을 실제 앱에
로드해 UI "Auto subject"로 분할하고, 전해상도 누끼 PNG와 알파 100%/400%/에지 400% 스크린샷을 저장했다.

| # | 파일 | 분류 | 소프트 에지 | 워밍 추론 | 판정 |
|---|------|------|------------|-----------|------|
| 1 | qa-hair-01 | 인물(바람에 날리는 금발) | 9.5% | 2.41 s | 사용 가능 — 잔머리 스트랜드 보존 |
| 2 | qa-hair-02 | 인물(아프로/수염) | 9.8% | 2.48 s | 사용 가능 |
| 3 | qa-hair-03 | 인물(긴 흑발) | 4.9% | 2.38 s | 사용 가능 |
| 4 | qa-hair-04 | 인물(앞머리) | 3.4% | 2.33 s | 사용 가능 |
| 5 | qa-fur-01 | 고양이(긴 털) | 6.4% | 2.65 s | 교정 ≤2획 — 배경 천 조각이 유령으로 남음(지우기) |
| 6 | qa-fur-02 | 개(곱슬 털) | 4.5% | 2.50 s | 사용 가능 |
| 7 | qa-fur-03 | 개(흰 털) | 5.3% | 2.62 s | 사용 가능 |
| 8 | qa-fur-04 | 토끼 | 3.3% | 2.55 s | 사용 가능 |
| 9 | qa-obj-01 | 자전거(스포크/프레임) | 9.1% | 2.66 s | 사용 가능 |
| 10 | qa-obj-02 | 화분 식물(잎 윤곽) | 0.0% | 2.43 s | **실패** — 알파 전체 0(빈 결과). 수동 페인트 폴백 |
| 11 | qa-obj-03 | 마른 꽃(가는 줄기) | 7.9% | 2.50 s | 사용 가능 |
| 12 | qa-obj-04 | 의자(가는 다리) | 5.3% | 2.49 s | 교정 ≤2획 — 뒤쪽 다리 하단 유실(추가) |

집계: **사용 가능 9/12 (목표 ≥8 충족)**, 2획 이내 교정 2장, 실패 1장(qa-obj-02).

증거 경로 — **실제 앱 원본 PNG 캡처**(리사이즈/보정/메타스트립 없음), 카테고리-케이스 이름:

- `docs/phase1/qa-evidence/hf01/<category>-<NN>-1440.png` — 데스크톱 1440×900 앱 화면
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-390.png` — 모바일 390×844 앱 화면(패널 열림)
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-cutout.png` — 원본 해상도 누끼(투명 PNG)
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-cutout-100.png` — 체커보드 위 누끼 100%
- `docs/phase1/qa-evidence/hf01/<category>-<NN>-edges-100.png` / `-edges-400.png` — 소프트 에지 오버레이 100%/400%
- `docs/phase1/qa-evidence/hf01/interim/` — PO 조기 검수용 2케이스 배치(커밋 5d2b389)
- `docs/phase1/hf-01-matte/quality-meta.json` — 위 표의 원시 측정값

카테고리 이름 매핑: `qa-hair-0N` → `person-hair-0N`, `qa-fur-0N` → `fur-animal-0N`, `qa-obj-0N` → `object-0N`.
400% 캡처는 인스펙터가 소프트 에지 중심으로 자동 스크롤한 상태를 그대로 저장한다.

## 4. 게이트

- `npx tsc --noEmit` → 0
- 신규 유닛: `tests/subject-matte.test.ts`(11) + `tests/matte-model.test.ts`(8) + `tests/matte-inference.test.ts`(5) = 24 PASS
- E2E: `tests/e2e/lens-matte-app.spec.ts`
  - `chromium-webgpu`(1440×900) PASS, `mobile-chromium-webgpu`(390×844) PASS — 최초 로드+자동 분할+알파 검사+재생성 결정성+Clear
  - 기본 `chromium` 프로젝트(WebGPU 없음)에서는 `WebGPU unavailable` 사유로 skip — 가짜 통과 없음
  - WebGPU 프로젝트는 `playwright.config.ts`에 추가만 했다(기존 프로젝트 동작 불변)
- 실행: `E2E_PORT=5273 PW_REUSE_SERVER=1 PW_PROJECT=chromium-webgpu,mobile-chromium-webgpu npx playwright test tests/e2e/lens-matte-app.spec.ts`

## 5. 이번 단계에서 하지 않은 것 / Q01 요청

1. **수동 add/subtract 교정 UI 미구현** — 엔진 합성(`composeMatteAlpha(base, add, erase)`)과
   `maskUiStore` 상태(matting/refine)는 준비됐지만, 실제 브러시 입력은 Q01 소유 파일 배선이 필요하다:
   - 계약 v11(제안): `LensBlurState`에 선택 필드 `matteAdd?: MaskData[] | null`, `matteErase?: MaskData[] | null`
     추가 + normalize/validate. 플래너는 이 필드를 무시해야 한다.
   - `Viewport.tsx:838-855`의 `LensBlurOverlay`에 `matteAdd/matteErase` + 콜백을 전달해 기존 Focus/Defocus/Eraser
     브러시 모델을 재사용. 스트로크당 undo 1엔트리는 editorStore 히스토리 배선 필요.
   - 자동 결과는 베이스 레이어(스토어 보관, 영속화하지 않음), 합성 알파 = clamp(auto + added − erased).
2. **PSF/보케 연결 없음** — radial 기본값/플래너/렌더러 그대로.
3. **onnxruntime-web 로딩 정책** — 현재 핀 고정 jsDelivr CDN에서 지연 로드(부팅 요청 불변). 의존성 추가 또는
   로컬 벤더링 여부는 Q01/Q00 승인 사항. 오프라인 동작은 미지원(캐시 후 가중치는 로컬).
4. **실기기 성능** — 모바일 수치는 390 뷰포트 에뮬레이션이다. 실제 폰 GPU에서 예산 재측정이 필요하다.
5. qa-obj-02(실내 화분) 실패 케이스는 모델 한계로 남긴다. 실패 시 UI는 명확한 실패 상태를 보여주고 수동 페인트를
   폴백으로 안내한다.
