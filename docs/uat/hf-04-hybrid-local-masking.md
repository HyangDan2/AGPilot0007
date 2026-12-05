# WO-HF-04 — Hybrid Local Masking (Phase 1) · 검수 갤러리 & UAT

- 브랜치: `feature/hf-04-hybrid-local-masking` (분기 기준 `feature/hf-03-1-upright-correction` @ `530eefa`)
- `main`·`beta` 병합·배포 없음
- 이 문서의 모든 이미지는 **제품 코드 경로**로 생성했습니다. 편집 UI는 실제 포인터 입력(스포이드 탭, 브러시 드래그, 슬라이더)으로 조작했고, "Actual Export" 열은 Export 다이얼로그가 호출하는 것과 같은 `prepareExportImage`로 만든 PNG입니다. 목업·합성 마스크·테스트 알파 주입은 없습니다.
- 측정 원본: [`assets/measurements.json`](./hf-04/assets/measurements.json)
- 사진 출처: 인물(A·UAT 내부)은 저장소의 HF-02 실사진(`docs/hf-02/assets/source/case3-portrait-foreground.jpg`), 풍경·사막·고대비 설경은 Unsplash 실사진(Unsplash License)입니다. 합성 이미지·목업은 없습니다.
- 생성 명령: `node tools/qa/hf04-uat.mjs --out docs/uat/hf-04/assets --only a,b` … (`--only`로 케이스별 실행, 결과는 병합 저장)

## 1. 무엇을 만들었나

| WO | 구현 |
| --- | --- |
| WO-01 감사 | 비노출 상태로 남아 있던 CP3 로컬 스테이지(`LocalStagePlan`, `LOCAL_STAGE_FRAGMENT`, uniform 바인딩, 텍스처 예산, `planLocalStage`, WebGL 백엔드/익스포터의 로컬 패스)를 그대로 재사용. legacy `localMasks` UI·GPU 경로를 되살리지 않고 **레이어 계약만 새로 얹었다** |
| WO-02 통합 엔진 | `src/engine/contracts/maskLayers.ts` — 레이어 = `id/name/sourceImageId/sources[]/enabled/inverted/feather/opacity/adjustment/revision`. 소스는 Subject·Background·Color Range·Luminance Range·Brush, 각 소스에 `add/subtract/intersect`. Add·Subtract·Intersect·Invert·Feather·Duplicate·Rename·Delete 전부 지원, 커버리지는 `[0,1]` 클램프 유지. 좌표계는 source NIS + `frameProjection` 재사용 |
| WO-03 마스크 생성 | Select Subject = 기존 자동 마테 재사용(유효 알파 있으면 재추론 없음, Lens Blur 보호 스트로크와 독립). Select Background = 같은 마테의 반전(추가 추론 없음). Color Range = 복수 스포이드 샘플 + HSV/Lab 거리 + Tolerance + Soft transition, **원본 화소 고정 기준**. Luminance Range = Min/Max + Soft transition + Shadows/Midtone/Highlight 프리셋. Brush = Add/Remove, Size/Feather/Flow, 스트로크 Undo/Clear, 마우스+터치 |
| WO-04 국소 보정 | Exposure·Contrast·Highlights·Shadows·Temperature·Tint·Saturation (전역과 같은 정의·방향, `ADJUSTMENT_DEFINITIONS` 클램프). 마스크 외부 무적용(아래 수치), 알파 경계 보간, 레이어 순서 = 그룹 순서, 슬라이더 변경 시 AI/마스크 재생성 없음. 순서·좌표계는 `docs/hf-04/ADR-01-mask-stage-order.md` |
| WO-05 UI/UX | Create Mask(구현된 5종만), Mask Layer Manager(썸네일·커버리지 %·이름/유형·Enable·Rename·Duplicate·Delete·선택 시에만 보정부), Preview(Off / Colour overlay / B&W mask / Before-After, 보정과 독립), 모바일은 Guided Upright UX 재사용(전용 편집 바, 44 px+ 터치 타깃, 상세 접힘, 사진 터치 시 시트 자동 접힘), PC/모바일 동일 기능 노출 |
| WO-06 트랜잭션·저장 | `beginMaskLayerSession → draft → commit(1개 이력) / cancel(상태+이력 커서 복원)`, 세션 중 undo/redo 차단, 사진 전환 시 레이어·세션 초기화, 레시피 스키마 12 + 워크스페이스 세션 복원, 구버전 레시피 호환 |
| WO-07/08 성능·정합 | 마스크 그리드(짧은 변 384)와 이미지/프리뷰 해상도 분리, 컴파일 캐시(레이어 revision + 투영 + 마테 + 그리드), 플랜 캐시, Export는 같은 그리드 사용. 프리뷰·Export 정합 수치는 아래 |

## 2. 케이스 요약

측정값은 원본 해상도 Export 두 장(마스크 On/Off)의 픽셀 차이를 그 마스크 커버리지로 나눈 값입니다. 단위는 0–255, RGB 평균.

| 케이스 | 사진 / 기기 | 마스크 | 커버리지 | Export | 마스크 안 평균 Δ | 마스크 밖 평균 Δ |
| --- | --- | --- | --- | --- | --- | --- |
| A 인물 | 실사진 인물 / Pixel 7 (390×844) | Select Subject + Exposure +1.0 | 44.5 % | 854×1280 | **53.4** | **0.073** |
| B 풍경 | 실사진 호수·산 / PC 1440×900 | 색상 범위 하늘(Sat −55, Exp −0.3) + 색상 범위 삼림(Sat +45) | 17.3 % · 8.5 % | 1800×1200 | 39.4 / 2.09 | 0.028 / 0.023 |
| C 사막 | 실사진 모래·암석 / PC | 색상 범위 모래 + Temperature 26 · Contrast 28 + 브러시 Add/Remove | 39.4 % | 1800×1192 | **14.4** | **0.093** |
| D 휘도·복수 | 실사진 고대비 설경 / PC | Shadows(0–0.35, +55/+0.35) + Highlights(0.65–1, −60/−0.3) | 40.1 % · 14.0 % | 1800×1072 | 25.7 / **59.3** | 0.072 / 0.058 |
| E 복합 | 실사진 사막 / Pixel 7 | Guided Upright + Subject(+0.8) + Lens Blur 35 | 11.5 % | 1705×1129 | **58.3** | **0.042** |

- **마스크 밖 평균 Δ 0.03–0.09**는 8-bit 반올림 수준입니다. 마스크 밖 최대 Δ(14–36)는 마스크 경계 바로 바깥의 부드러운 전이(커버리지 0.05 미만)에서 나온 값입니다.
- B의 삼림 레이어 Δ가 작은 것은 어두운 녹색에 Saturation +45를 준 실제 결과입니다(커버리지 8.5 %).
- D의 두 레이어를 동시에 켠 전체 Δ는 34.2(안) / 0.37(밖)입니다.

### E — 프리뷰/Export 정합성 (Guided Upright + Lens Blur + 로컬 마스크)

| 비교 | 결과 |
| --- | --- |
| 프리뷰 해상도(1024×678) Export vs 원본 해상도(1705×1129) Export (같은 설정, 리샘플 후 비교) | 평균 Δ **0.60**, 최대 Δ 119 |
| Lens Blur Off → On (같은 마스크) | 평균 Δ 14.36 — 블러가 실제로 걸린다 |
| Lens Blur On 상태의 마스크 On/Off | 안 58.34 / 밖 0.042 — **블러와 국소 보정이 동시에 유지** |

최대 Δ 119는 Guided Upright Crop 경계(유효영역 밖 → 안) 한 줄에서 발생합니다. 평균 0.60은 리샘플 보간 차이 수준이고, 마스크 정합 자체는 위 On/Off 수치로 확인됩니다.

> **이 케이스에서 실제 결함을 하나 잡았습니다.** Lens Blur가 켜지면 국소 보정이 Export에서 통째로 사라졌습니다(마스크 On/Off Export가 **바이트 단위로 동일**). 원인은 `RenderTarget.ensure`가 활성 텍스처 유닛에 새 텍스처를 바인딩한 것 — 로컬 스테이지가 마스크를 유닛 5에 묶어 둔 뒤 렌즈 씬 타깃이 같은 유닛을 빈 텍스처로 덮었습니다. 렌더 타깃을 스크래치 유닛에서 할당하고 호출자의 유닛을 복원하도록 고쳤고, 마스크 바인딩을 드로 직전에 다시 걸도록 했습니다. 회귀 검사는 `tests/render-target-binding.test.ts`입니다.

## 3. 케이스별 이미지

### A — 인물: Select Subject + Exposure (실제 자동 마테)

자동 마테는 Pixel 7 프로파일에서 U2-Netp 320(WASM)으로 실제 추론한 결과입니다(모델 로그: `u2netp-320-fp32-compat`, `provider: wasm`). 마스크 전체 44.5 %.

| 원본 | 마스크 오버레이 | B&W 마스크 |
| --- | --- | --- |
| ![original](./hf-04/assets/case-a-01-original.png) | ![overlay](./hf-04/assets/case-a-02-mask-overlay.png) | ![alpha](./hf-04/assets/case-a-03-alpha-mask.png) |

| 로컬 보정(+1.0 EV) | 오버레이 끈 결과 | 모바일 UI |
| --- | --- | --- |
| ![adjust](./hf-04/assets/case-a-04-adjustment.png) | ![result](./hf-04/assets/case-a-05-result-preview.png) | ![ui](./hf-04/assets/case-a-06-ui-mobile.png) |

| Actual Export |
| --- |
| ![export](./hf-04/assets/case-a-portrait-subject/case-a-07-export.png) |

### B — 풍경: 색상 범위 하늘 + 삼림

| 원본 | 하늘 오버레이 | 하늘 B&W |
| --- | --- | --- |
| ![original](./hf-04/assets/case-b-01-original.png) | ![sky](./hf-04/assets/case-b-02-sky-overlay.png) | ![sky alpha](./hf-04/assets/case-b-03-sky-alpha.png) |

| 삼림 레이어 오버레이 | 결과(오버레이 Off) | PC UI |
| --- | --- | --- |
| ![veg](./hf-04/assets/case-b-04-vegetation-overlay.png) | ![result](./hf-04/assets/case-b-05-result-preview.png) | ![ui](./hf-04/assets/case-b-06-ui-pc.png) |

| Actual Export |
| --- |
| ![export](./hf-04/assets/case-b-landscape-color/case-b-07-export.png) |

### C — 사막: 모래색 + Temperature/Contrast + 브러시 교정

브러시는 실제 드래그로 그렸습니다: 차가운 그림자 위를 Remove로 빼고, 색 범위가 놓친 모래를 Add로 보강했습니다. (Semantic 표현 없음 — 색 거리 + 브러시만 사용)

| 원본 | 모래 오버레이 | 브러시 Remove 직후 |
| --- | --- | --- |
| ![original](./hf-04/assets/case-c-01-original.png) | ![sand](./hf-04/assets/case-c-02-sand-overlay.png) | ![brush](./hf-04/assets/case-c-03-brush-subtract.png) |

| B&W 마스크(Add/Remove 반영) | 결과 | PC UI |
| --- | --- | --- |
| ![alpha](./hf-04/assets/case-c-04-alpha-mask.png) | ![result](./hf-04/assets/case-c-05-result-preview.png) | ![ui](./hf-04/assets/case-c-06-ui-pc.png) |

| Actual Export |
| --- |
| ![export](./hf-04/assets/case-c-desert-sand/case-c-07-export.png) |

### D — 휘도 대역 + 복수 마스크 (활성/비활성/Undo-Redo)

| 원본 | Shadows 오버레이 | Shadows B&W |
| --- | --- | --- |
| ![original](./hf-04/assets/case-d-01-original.png) | ![shadows](./hf-04/assets/case-d-02-shadows-overlay.png) | ![shadows alpha](./hf-04/assets/case-d-03-shadows-alpha.png) |

| Highlights 오버레이 | Highlights B&W | Highlights 비활성 |
| --- | --- | --- |
| ![hl](./hf-04/assets/case-d-04-highlights-overlay.png) | ![hl alpha](./hf-04/assets/case-d-04b-highlights-alpha.png) | ![disabled](./hf-04/assets/case-d-07-highlights-disabled.png) |

| 두 레이어 결과 | PC UI | Actual Export |
| --- | --- | --- |
| ![result](./hf-04/assets/case-d-05-result-preview.png) | ![ui](./hf-04/assets/case-d-06-ui-pc.png) | ![export](./hf-04/assets/case-d-luminance-multi/case-d-08-export.png) |

- Apply 후 이력은 1개 엔트리이고, Undo 한 번에 레이어 0개로 돌아갔습니다(`afterUndo.layers = []`).
- 두 번째 레이어의 체크를 끄면 화면이 즉시 Highlights 보정만 빠진 상태로 바뀌고, 다시 켜면 복원됩니다.

### E — 복합: Guided Upright + Lens Blur + 로컬 마스크

| 원본 | Guided Upright 적용 | 워프된 프레임의 마스크 오버레이 |
| --- | --- | --- |
| ![original](./hf-04/assets/case-e-01-original.png) | ![upright](./hf-04/assets/case-e-02-upright.png) | ![overlay](./hf-04/assets/case-e-03-mask-overlay-on-warped-frame.png) |

| 워프된 프레임의 B&W 마스크 | Lens Blur + 마스크 결과 | 모바일 UI |
| --- | --- | --- |
| ![alpha](./hf-04/assets/case-e-04-alpha-on-warped-frame.png) | ![lens](./hf-04/assets/case-e-05-lensblur-upright-mask.png) | ![ui](./hf-04/assets/case-e-06-ui-mobile.png) |

| Actual Export (원본 해상도) |
| --- |
| ![export](./hf-04/assets/case-e-combined/case-e-07-export.png) |

### F — 모바일 390×844 (터치 타깃 실측)

| 편집 화면 | Tools 시트 | 마스크 바 (상세 접힘) |
| --- | --- | --- |
| ![editor](./hf-04/assets/case-f-01-editor.png) | ![sheet](./hf-04/assets/case-f-02-tools-sheet.png) | ![bar](./hf-04/assets/case-f-03-mask-bar.png) |

| 상세(절대 배치 시트) | 모바일 B&W 마스크 |
| --- | --- |
| ![details](./hf-04/assets/case-f-04-details-absolute.png) | ![alpha](./hf-04/assets/case-f-05-alpha-mobile.png) |

실측 터치 타깃(px): Apply 51×44, Cancel 75×44, Reset 69×44, Details 69×44, Brush 70×45 — 모두 최소 44 px 이상입니다. 사진을 터치하면 상세 시트가 자동으로 접혀 사진이 가려지지 않습니다.

## 4. 조작 계약 (요약)

- **트랜잭션**: 마스크 편집은 세션입니다. 편집 중에는 이력이 늘지 않고, Apply가 한 엔트리를 쓰고, Cancel은 상태와 이력 커서를 함께 되돌립니다. 사진을 바꾸면 레이어와 세션이 초기화되어 다음 사진으로 새지 않습니다.
- **자동 마테**: Select Subject/Background는 이미 있는 마테를 재사용합니다. 마테가 없으면 한 번만 추론하고, Lens Blur의 수정 스트로크는 건드리지 않습니다.
- **Preview 독립**: Off / Colour overlay / B&W mask / Before-After는 보정값과 무관하게 동작합니다.
- **저장**: 레시피 스키마 12에 `maskLayers`(소스만, 알파 제외). 구버전 레시피는 그대로 열리고, 마스크가 없는 사진은 이전 스키마로 저장됩니다.

## 5. 검증

- `npx tsc --noEmit` **통과**
- 신규 단위 검사
  - `tests/mask-layers.test.ts` (18건): 계약 정규화·검증·한계, 그리드 크기, Subject/Background, Invert/Feather, 색 거리(HSV·Lab)·복수 샘플·Subtract 브러시, 휘도 대역/프리셋, 브러시 기하, 투영을 통한 워크 정합, 결정성, 입력이 없을 때 무해 처리
  - `tests/mask-layer-store.test.ts` (17건): draft가 이력에 안 남음, Apply 1엔트리, Cancel 복원, 빈 세션 무시, 사진 전환 누수 없음, 레이어 CRUD·순서·8개 상한, 소스 Add/Subtract/Intersect, revision 증가, 브러시 스트로크 편집, 레시피 v12 왕복·구버전 호환·잘못된 필드 거부·적용, 선택 브리지
  - `tests/render-target-binding.test.ts` (3건): 렌더 타깃이 스크래치 유닛에서 할당되고 호출자 유닛을 복원하는지(위 결함의 회귀)
- 기존 검사 조정: `RECIPE_SCHEMA_MAX` 11 → 12에 맞춰 스키마 상한을 상수 비교로 바꾼 3개 테스트, `localStageTextureBudget`의 스크래치 유닛 예약 반영 1개
- 전체 `npx vitest run`: **865건 중 863 통과 / 2 skip / 실패 0건**, 파일 105개 중 98 통과 · 2 skip · 5 파일은 **수집 단계에서 실패**합니다. 그 5개는 모두 RAW 계열(`rawDevelopDelta`·`rawMemory`·`rawParity`·`rawRedevelop`·`rawSourceDecoder`)이고, 이 체크아웃의 Vite 의존성 캐시가 `flashraw`를 다른 체크아웃 경로(`/workspace/AGPilot0007/node_modules/flashraw/...`)로 해석해 샌드박스가 거부하는 **환경 문제**입니다(테스트 본문 실행 전에 멈춤). 이번 변경과 무관합니다.
- Production Build: `npm run build` **1회 통과** (`tsc && vite build`, 19.5 s, PWA 프리캐시 56개)

## 6. 확인하지 못한 것 (정직하게)

1. **실기기 미검증**: 터치 드래그 감도·발열·iOS WebKit의 메모리 압박은 확인하지 못했습니다. 컨테이너의 Chromium(Pixel 7 프로파일, 소프트웨어 GL)만 사용했습니다.
2. **데스크톱 자동 마테**: 이 컨테이너의 Chromium은 하드웨어 WebGPU가 없어 512 그래프를 빌드하면 페이지가 죽습니다(P0.1 노트와 동일). 그래서 Subject 계열(A·E)은 **폰 프로파일의 U2-Netp 320 WASM** 경로로만 실측했습니다. 데스크톱 512 경로는 코드상 같은 `ensureSubjectMatte()`를 타지만 이번에 실행 증거가 없습니다.
3. **Lens Blur 품질**: E의 마테는 사막 풍경에서 얇은 지형 띠를 잡아 블러가 과장되어 보입니다. 마스크·블러·워프의 기하 정합을 재는 케이스이지 미적 품질 평가가 아닙니다.
4. **타일 Export × 마스크**: 마스크가 활성이면 타일 경로를 쓰지 않도록 막았습니다(기존 로컬 보정과 같은 규칙). GPU 한도를 넘는 초대형 Export에서 마스크를 쓰려면 타일마다 프레임 전역 커버리지를 잘라 넣는 작업이 남아 있습니다.
5. **워크샵 세션 복원**: 사진 전환 시 세션 복원 코드에 `maskLayers`를 연결했지만, 폴더 워크스페이스에서 사진을 오가며 마스크가 복원되는 장면은 UAT로 찍지 않았습니다(단위 검사는 setImage 초기화만 확인).
6. **레시피로 연 마스크의 재현성**: 저장은 소스만 합니다. 사진이 바뀌면 Subject 마스크는 그 사진의 마테를 다시 쓰므로 다른 모양이 됩니다(의도된 동작) — 이 경우를 화면으로 보여주지는 않았습니다.
