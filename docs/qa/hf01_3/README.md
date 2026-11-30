# WO-HF-01.3 — Matte × PSF 통합 · 레거시 UI 정리 (PO 검수 갤러리)

- 브랜치: `feature/hf-01-2-model-upgrade` (base `145ef797b254e83763cfa44aa9288cff1ebc79fe`)
- 범위: 레거시 UI 숨김(WO-01) · 알파 × PSF 배경 분리 합성(WO-02) · 클린 Lens Blur UI(WO-03) · 사진별 상태·내보내기 정합(WO-04)
- 상태: **Draft 제출 — 기능·검증 완료, PO 판정 대기** (main/beta 병합·배포 없음)
- 증거 원본: `/workspace/downloads/hf01-3-qa/` (raw 캡처 + 이 문서의 `img/` 사본)

---

## 0. 먼저 읽을 것 — 이 검증이 유효한 범위

| 항목 | 값 |
| --- | --- |
| 호스트 | 2 vCPU · 사용자 프로세스/스레드 상한 **256**(상향 불가) · 메모리 공유 호스트 |
| 브라우저 | Playwright **Chromium 1254**(풀 빌드), `--enable-unsafe-webgpu --enable-unsafe-swiftshader` |
| WebGPU | ✅ 어댑터 있음(SwiftShader/Vulkan), ❌ `shader-f16` 없음 |
| 실제 추론 모델 | **U2-Netp 320 FP32 / WASM** — 앱이 고른 정식 폴백 경로(로그 `[Subject matte] active model:`) |
| 미검증 | BiRefNet 1024/512 **WebGPU 세션**(이 호스트에서 그래프 실행 실패), 실기기 GPU, 8192px 초과 타일 내보내기 |

### 왜 BiRefNet WebGPU가 아니라 WASM 폴백으로 돌았나

이 호스트에서 BiRefNet 512 FP32 그래프는 ORT WebGPU에서 `Conv2dMM ... deferred dispatch` 오류로 실패하고,
그 시점에 **GPU 프로세스가 죽으면서 같은 프로세스의 WebGL2 프리뷰 컨텍스트까지 같이 사라진다**
(`WebGL: CONTEXT_LOST_WEBGL`, `WebGL2 context lost`). 그러면 UAT 자체가 불가능해지므로
`tools/qa/hf013-uat.mjs`는 기본값으로 **BiRefNet 가중치 요청만 차단**하고(`HF013_ALLOW_WEBGPU_MODEL=1`로 해제),
앱이 스스로 내려가는 문서화된 폴백(U2-Netp 320, 4.6 MB)으로 프리뷰·내보내기 경로를 검증했다.

따라서 아래 **알파 품질은 폴백 모델의 품질**이고, 합성·상태·UI·내보내기 계약은 모델과 무관하게 검증된다.
BiRefNet 1024(이 브랜치 기본값)의 매트 품질은 이 호스트에서 **미측정**이다.

---

## 1. 무엇을 바꿨나

### WO-01 — 레거시 UI 숨김 (PC·모바일)

| 숨긴 것 | 위치 | 보존한 것 |
| --- | --- | --- |
| Geometry 패널(Crop/Rotate/Straighten/Perspective)과 Crop 토글 | `PhaseTools` → 제거 | `GeometryPanel`, `GeometryOverlay`, `geometry` 계약·`setGeometry`·레시피 필드 |
| Local Masks 패널(Brush/Linear/Radial/Luminance/Color Range)과 캔버스 마스크 오버레이 | `PhaseTools` → 제거, `Viewport`의 `MaskEditingOverlay` 비활성 | `maskUiStore`, `localAdjustments` 계약, `MaskListPanel`·마스크 엔진, 레시피 마스크 로드 |
| 레거시 Lens Blur 조작(Paint subject, depth clear, Radial depth 상태, Focus plane/range, Blades, Rotation, Highlight boost, Quality, Edge feather, Halo suppression) | `LensBlurPanel` 재작성 | 계약 필드·기본값·정규화·레시피 호환은 그대로 |

Lens Blur의 **Subject Matte 보정 브러시는 Local Mask 엔진과 완전히 분리**되어 있다(`matteAdd`/`matteErase` → `matteAdd`는 레거시 depth 가이드가 아니라 매트 합성에만 쓰인다).

### WO-02 — Alpha × PSF 통합

```
Original → Subject Segmentation → Alpha Matte Refinement
        → FG/BG Separation (background plate) → Background PSF Blur
        → Alpha Composite → Final
```

- **배경판(plate)**: 마스크가 배경이라고 본 픽셀만으로 정규화 컨볼루션 → 3회 전파로 피사체 내부를 주변 배경색으로 채운다(`BACKGROUND_CUTOFF = 0.25` — 경계 혼합 픽셀은 투표하지 않는다).
- **PSF 게더는 프레임이 아니라 plate에 적용**한다. 피사체 색이 블러 신호에 아예 포함되지 않으므로 헤일로·고스팅·색 번짐이 생길 수 없다.
- **합성**: `mix(blurred_plate, sharp_scene, alpha)` — 반투명 머리카락은 자기 알파만큼만 섞인다(컷아웃 대체 아님).
- **Radial depth 자동 폴백 제거**: 매트도 레거시 depth 가이드도 없으면 `planLensBlur`가 `null`을 돌려 렌즈 단계가 완전히 비활성이다. 패널을 켜도 임의 프레임을 블러하지 않는다.
- **수동 브러시 즉시 반영**: 스트로크 → 150 ms 디바운스 → 알파 재정제 → `matteVersion` 증가 → Viewport 렌더(`lensCacheRef` 키에 알파 객체 포함).

### WO-03 — 클린 Lens Blur UI

노출 컨트롤은 아래 11개뿐이다(자동 매트 생성 후 실측, `ui-contract-after-matte`).
`lens-blur-enabled` · `matte-auto` · `matte-clear` · `lens-paint-mode-subject`(Add) · `lens-paint-mode-erase`(Remove) · `lens-brush-size` · `matte-undo` · `matte-redo` · `lens-blur-amount` · `lens-aperture` · `lens-bokeh-shape` (+ 매트 검사 뷰 `matte-inspector`: Cutout/Alpha/Edges, 100/400%).

### WO-04 — 상태·내보내기

- **사진별**: 워크스페이스 세션이 `lensBlur`를 함께 저장·복원하고, 매트는 `maskUiStore.matteByPhoto`(최대 8장, LRU)에 사진 키(`workspaceKey`/`sourceUrl`)로 보관한다. 사진 전환 시 이전 매트를 보관하고 대상 사진의 매트를 복원하며, 없으면 **비운다**(누수 없음). 스트로크는 편집 히스토리 1엔트리 = Undo/Redo 1회.
- **프리뷰 = 내보내기**: 같은 `planLensBlur(state, size, capability, alpha)`를 쓰고, 내보내기는 `RenderSettings.alphaMatte`로 **같은 알파**를 넘긴다. 필름 프로필·색 보정은 기존 경로 그대로(합성은 색 파이프라인 뒤).

### 코드

| 파일 | 변경 |
| --- | --- |
| `src/engine/optical/alphaMatte.ts` | 신규 — 알파 계약·리샘플·depth 변환·배경판(CPU 참조) |
| `src/engine/optical/alphaPsfReference.ts` | 신규 — CPU 합성 참조 + naive 비교(테스트·QA용) |
| `src/engine/optical/lensBlur.ts` | 플래너에 `alpha` 인자, 폴백 제거, `LENS_PLATE_FRAGMENT` 추가, 합성 셰이더 |
| `src/engine/contracts/lensBlur.ts` | `LensBlurPlan.alpha/alphaMode/alphaRect` |
| `src/engine/optical/lensTiled.ts` | 타일별 `alphaRect`(프레임 좌표)와 알파 depth |
| `src/engine/optical/lensTiledExport.ts`, `src/engine/export/imageExporter.ts` | 알파 전달 |
| `src/engine/renderer/webglRenderer.ts` | 배경판 패스(seed+3 refine, 하프 해상도), 알파 업로드(R8, row flip), 알파 합성 유니폼 |
| `src/engine/pipeline/renderSettings.ts` | `alphaMatte` |
| `src/stores/maskUiStore.ts` | 사진별 매트 캐시 |
| `src/stores/workspaceStore.ts` | 세션에 `lensBlur` |
| `src/components/PhaseTools.tsx` | 레거시 Geometry/Masks 섹션 제거 |
| `src/components/optical/LensBlurPanel.tsx` | 재작성(클린 UI) |
| `src/components/Viewport.tsx` | 알파를 플래너에 전달·캐시 키, 매트 버전 렌더 의존, 레거시 오버레이 비활성 |
| `src/components/ExportModal.tsx` | 내보내기에 알파 전달 |
| `tools/qa/hf013-uat.mjs`, `tools/qa/hf013-serve.mjs`, `tools/qa/hf013-gallery.py` | 신규 — 재현용 UAT 하네스 |
| `tests/alpha-psf.test.ts`, `tests/lens-photo-state.test.ts` | 신규 |
| `tests/lens-blur.test.ts`, `tests/lens-tiled.test.ts` | 폴백 제거 계약·알파 경로로 갱신 |

---

## 2. 실행한 검사

| 검사 | 결과 |
| --- | --- |
| `npx tsc --noEmit` | 통과(0 오류) |
| `npx vite build` | 통과(`✓ built in 16.15s`) |
| 집중 Vitest 16파일 (`lens-blur`, `lens-subject`, `lens-tiled`, `lensBlurHistory`, `alpha-psf`, `lens-photo-state`, `cp4LensRecipe`, `cp4Renderer`, `cp4Contracts`, `optical-stage`, `engineContractCorrective`, `maskBridge`, `masks-limits`, `local-mask-raster`, `editorStoreRawRouting`, `q04Workspace`) | **197/197 통과** |

주요 신규 단언:
- 매트 없음 → `planLensBlur` = `null`(자동 radial 폴백 없음), 잘못된 매트도 무시.
- subject 픽셀은 원본과 바이트 동일(허용 오차 1e-3), 반투명 알파는 비율대로 혼합.
- **헤일로**: 경계 첫 배경 픽셀에서 R−B가 naive 0.430 → 분리 0.032(약 13배 감소), x=33 0.280 → 0.020, x=34 0.182 → 0.020.
- 수동 알파 편집 → 같은 프레임에서 합성 결과 변화(깊이·합성 모두 새 매트 기준).
- 사진별 매트 캐시: 전환 시 비움/복원, LRU 8장, `forget`.
- 타일: 크롭별 `alphaRect` 프레임 좌표 매핑, 매트 경로 guard 0.

---

## 3. UAT-01 인물

원본: `public/samples/film_test_portrait.jpg` (1264×848) · 필름 FS-001 VÆRN · Blur amount 1.00 · Aperture f/1.8 · Bokeh 6 blades

| 원본 | 알파 마스크 | 프리뷰(블러) | 내보내기(1264×848) | 경계 확대(2×) |
| --- | --- | --- | --- | --- |
| [원본](img/uat01-original.jpg) | [알파](img/uat01-alpha.png) | [프리뷰](img/uat01-preview.jpg) | [내보내기](img/uat01-export.jpg) | [확대](img/uat01-edge-zoom.jpg) |

![원본](img/uat01-original.jpg)
![알파](img/uat01-alpha.png)
![프리뷰](img/uat01-preview.jpg)
![내보내기](img/uat01-export.jpg)
![경계 확대](img/uat01-edge-zoom.jpg)

- 자동 매트: `Ready · 2.4% soft edge`, 1.6~2.1 s infer / 0.1 s refine (U2-Netp 320, `320 grid`).
- 피사체 선명도 유지 **0.981**(프리뷰 전/후 라플라시안 분산비), 배경 선명도 **0.134**(86.6% 감소).
- 경계 확대에서 보이는 얇은 어두운 테두리는 **폴백 320 매트의 스커트**다(피사체 색이 배경 블러로 새는 현상이 아니다 — 배경판에는 피사체 색이 들어가지 않는다).

---

## 4. UAT-02 오브젝트

원본: *Frothy coffee in a green cup (Unsplash).jpg* — **CC0**, Wikimedia Commons (Unsplash 경유), 1920×1280, 이 저장소에 원본 미포함

| 원본 | 알파 마스크 | 프리뷰(블러) | 내보내기(1920×1280) | 경계 확대(2×) |
| --- | --- | --- | --- | --- |
| [원본](img/uat02-original.jpg) | [알파](img/uat02-alpha.png) | [프리뷰](img/uat02-preview.jpg) | [내보내기](img/uat02-export.jpg) | [확대](img/uat02-edge-zoom.jpg) |

![원본](img/uat02-original.jpg)
![알파](img/uat02-alpha.png)
![프리뷰](img/uat02-preview.jpg)
![내보내기](img/uat02-export.jpg)
![경계 확대](img/uat02-edge-zoom.jpg)

- 자동 매트: `Ready · 1.3% soft edge`, 1.5 s infer (320 grid).
- 피사체 유지 **0.878**, 배경 **0.347**(65% 감소). 컵·받침은 끝까지 선명, 나무 테이블·배경 인물은 부드럽게 정리되고 초록 컵 색이 보케에 번지지 않는다.
- 내보내기 11.5 s(1920×1280, WebGL2 소프트웨어 렌더): 프리뷰와 동일한 알파·PSF·색 계약.

### 실패 사례도 그대로 남긴다 — 자전거 (UAT-02b)

원본: *new-object-02* 흰 자전거(CC0, Fasalul Abid Shj). 폴백 모델은 **바퀴·표지판만** 피사체로 잡고 얇은 프레임을 놓쳤다. 그 결과 프레임이 배경과 함께 블러된다 — 합성 버그가 아니라 매트 실패이며, 파이프라인이 준 매트를 그대로 따랐다는 증거다.

| 원본 | 알파 | 내보내기 |
| --- | --- | --- |
| [원본](img/uat02b-original.jpg) | [알파](img/uat02b-alpha.png) | [내보내기](img/uat02b-export.jpg) |

셀렉티브 매트(Refine)로 보완하는 경로는 아래 브러시 검증으로 확인했다(즉시 반영 37,009 px 변화). BiRefNet 1024 기본값에서는 이 케이스가 개선되는지 **이 호스트에서 측정하지 못했다**.

---

## 5. UAT-03 UI 정리 (PC·모바일)

| PC — 패널(블러 전) | PC — 블러 적용 | PC — 브러시 보정 |
| --- | --- | --- |
| [PC](img/uat01-ui-pc-panel.jpg) | [PC](img/uat01-ui-pc-blur.jpg) | [브러시](img/uat01-ui-brush.jpg) |

| 모바일 390×844 — 패널 | 모바일 — 블러 |
| --- | --- |
| [모바일](img/uat03-ui-mobile-panel.jpg) | [모바일](img/uat03-ui-mobile-blur.jpg) |

기계 판독 결과(`report-*.json` → `ui-contract`):

| 검사 | 결과 |
| --- | --- |
| Geometry 패널/크롭 토글 | 없음 (`hasGeometryPanel: false`) |
| 로컬 마스크 섹션·Luminance/Radial | 없음 (`hasLegacyMasks: false`) |
| Paint subject / Depth clear / Focus plane | 없음 (`hasPaintSubject/hasDepthControls: false`) |
| Advanced(블레이드·회전·품질·하이라이트) | 없음 (`hasAdvanced: false`) |
| Edge feather / Halo suppression | 없음 |
| 노출 컨트롤 | 위 11개 + 매트 검사 뷰만 |

브러시 검증: Add 브러시로 좌상단을 칠하자 해당 영역이 즉시 선명으로 바뀌었고(`06-brush-before` → `06-brush-after`, 37,009/443,352 px 변화), Undo가 활성화됐다.

---

## 6. 남은 일 / 미검증

1. **BiRefNet 1024(브랜치 기본) WebGPU 실측** — 이 호스트에서 불가. 실기기(데스크톱 GPU)에서 인물/오브젝트 2케이스 재확인 필요.
2. **e2e 스펙 정리** — 레거시 패널 testid를 참조하는 `tests/e2e/geometry-ui.spec.ts`, `mask-editor.spec.ts`, `lens-blur-editor.spec.ts`, `lens-matte-app.spec.ts`, `lens-matte-fallback.spec.ts`, `lens-subject-app.spec.ts`, `mobile-ui-parity.spec.ts`는 이번 범위(집중 검사)에서 제외했고 **현재 상태로는 실패**한다. WO-01에서 항목을 숨긴 결과이므로 스펙 갱신이 필요하다.
3. **8192px 초과 타일 내보내기** — `alphaRect` 코드 경로와 유닛 단위(타일 매핑)만 검증했다. 실제 초대형 프레임 내보내기는 미실행.
4. **실기기 확인** — iOS Safari/Android Chrome의 WebGPU·메모리·발열은 미확인(프리뷰는 소프트웨어 WebGL2로만 측정).

---

## 7. 재현

```bash
# 1) 의존성/모델 준비 (가중치는 공개 저장소에 커밋하지 않는다)
npx vite build                                   # dist/ (public/models 포함)
node tools/qa/hf013-serve.mjs --root dist --port 4173

# 2) UAT (PC)
node tools/qa/hf013-uat.mjs --phase blur --case portrait \
  --photo public/samples/film_test_portrait.jpg \
  --url http://127.0.0.1:4173/ --out /workspace/downloads/hf01-3-qa/raw/portrait

# 3) UAT (모바일 390×844)
node tools/qa/hf013-uat.mjs --phase mobile --case portrait-mobile \
  --photo public/samples/film_test_portrait.jpg \
  --url http://127.0.0.1:4173/ --out /workspace/downloads/hf01-3-qa/raw/portrait-mobile

# 4) 갤러리·지표 생성
python3 tools/qa/hf013-gallery.py --raw /workspace/downloads/hf01-3-qa/raw --out docs/qa/hf01_3
```

환경 변수: `HF013_ALLOW_WEBGPU_MODEL=1`이면 BiRefNet 가중치 차단을 해제한다(이 호스트에서는 프리뷰 컨텍스트가 죽는다). 수치 원본은 [metrics.json](metrics.json).
