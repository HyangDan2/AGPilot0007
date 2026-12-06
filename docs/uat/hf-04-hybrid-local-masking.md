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

---

# WO-HF-04.1 — Hybrid Masking Final Correction (FIX-01 ~ FIX-05)

- 브랜치: `feature/hf-04-hybrid-local-masking` (Baseline `cd035a966154fd4b406d55a91bc68feed44453a1`, WO-HF-04 Phase 1 위에 교정)
- `main`·`beta` 병합·배포 없음
- 측정 원본: [`assets/hf041/measurements.json`](./hf-04/assets/hf041/measurements.json)
- 재현 명령: `node tools/qa/hf041-uat.mjs --only 1` … `--only 7` (케이스별 실행, `measurements.json`에 병합 저장)
- 대상 UAT 1~7은 모두 **제품 코드 경로**입니다. 사진은 워크스페이스/파일 입력으로 열고, 마스크는 실제 포인터 입력(스포이드 탭·슬라이더)으로 만들었고, Subject 마테는 모델(U2-Netp 320 WASM)의 실제 출력이며, "Actual Export"는 Export 다이얼로그와 같은 `prepareExportImage`입니다. 빠른 경로 수치는 앱 자체 계측(`window.__filmMaskMetrics`)에서 읽었습니다.

## 7. 무엇을 고쳤나

| FIX | 구현 |
| --- | --- |
| **FIX-01 비동기 사진 격리** | `autoSubjectMatte`가 요청마다 `requestGeneration`과 `photoKey`를 들고 있습니다. 진행률 콜백·성공·실패 모두 "현재 세대 + 현재 사진"을 확인한 뒤에만 Store에 씁니다. 사진 전환·세션 취소·새 요청은 세대를 올려 이전 결과를 무효화합니다(결과 자체는 그 사진의 캐시에만 저장). 마스크 사진 전환 시 `startMaskLayerBridge`가 세션을 닫고 런타임 캐시를 비웁니다. 마테가 아직 없는 Subject/Background 레이어는 `matteMissing`으로 컴파일되어 **알파 0, Invert 미적용** — 미생성 마스크의 Invert가 전체 이미지를 선택하던 현상을 제거했습니다. |
| **FIX-02 캐시 일관성** | 레이어 revision을 3종으로 분리: `revision`(Alpha·선택 영역), `projectionRevision`(Geometry/Crop, `frameProjection().key`에서 파생), `adjustmentRevision`(색·밝기·불투명도). 컴파일 캐시 키 = Photo ID + Alpha Identity + Projection Key + Matte Version + Grid. 렌더러 Plan 캐시 키 = Photo ID + Alpha Identity(레이어별) + Projection Key + Matte Version + 출력 규격 + 보정값. 다른 사진의 Matte는 `mattePhotoKey` 불일치로 아예 적용되지 않습니다. |
| **FIX-03 보정 Fast Path** | 슬라이더는 `adjustmentRevision`만 올리고 `revision`은 건드리지 않습니다. 컴파일 캐시는 알파 버퍼를 그대로 재사용하며 현재 보정값만 다시 붙입니다. 마스크 Canvas는 Alpha Identity로 캐시되어 같은 객체가 재사용되고, 렌더러는 `maskKeys`가 같으면 `texImage2D`를 생략하고 uniform만 갱신합니다. |
| **FIX-04 저해상도 마스크 텍스처** | Plan이 Grid(짧은 변 384) Canvas를 **출력 해상도로 확대하지 않고** 그대로 업로드하고, 기존 Local Adjustment Shader가 프레임 UV + LINEAR(양선형)로 샘플링합니다. 프리뷰·Export가 같은 버퍼·같은 좌표·같은 보간 규칙을 씁니다. 텍스처/Canvas는 신원이 같으면 재사용하고, 레이어 삭제·사진 전환·렌더러 파괴 시 삭제합니다(계측: `textureReleases`). 타일 Export가 필요한 초대형 프레임은 마스크 Stage를 따를 수 없어 렌더 표면 할당 전에 GPU/메모리 한도 이유와 함께 안전하게 거부합니다. |
| **FIX-05 워크스페이스·레시피 복원** | 워크스페이스 세션에 `maskLayers`를 포함(A→B→A에서 레이어·보정·Undo 이력 복원). 재진입 시 Matte는 메모리/결과 캐시를 먼저 쓰고, 없을 때만 모델을 1회 실행합니다. 레시피(v12) 적용 후 마스크 도구를 열 때도 같은 규칙으로 Subject Alpha를 복원합니다. 모델 준비/실패 상태는 패널 상태줄과 소스별 문구(`mask-matte-source-state`)로 표시합니다. |

## 8. 대상 UAT 1~7 결과

| # | 시나리오 | 결과 |
| --- | --- | --- |
| 1 | 사진 A 추론 중 → 사진 B 전환 | A 레이어(마테 없음 + Invert)는 **커버리지 0 / alphaMax 0 / matteMissing=true** — 전체 선택 없음. B에서는 **레이어 0개, alpha 없음, mattePhotoKey=B**. A 복귀 시 레이어 1개 복원, Matte 즉시 ready(추론 재실행 없음), 커버리지 55.5 %(Invert된 Subject) |
| 2 | 마스크 생성 후 Guided Upright | Projection Key `identity` → 새 키, `projectionRevision` 0 → 1. 커버리지 17.3 % → 18.7 %(크롭 반영). Export 1705×1137에서 마스크 안 평균 Δ **10.83**, 밖 **0.0073** — 워프 후에도 같은 하늘에 적용 |
| 3 | 보정 슬라이더 30회 연속 | **Alpha Compile 0회, Mask Canvas 0회, Texture Upload 0회** (Plan 재구성 27회, 런타임 캐시 히트 190회) |
| 4 | 복수 마스크 + 원본 해상도 Export | 두 레이어(Shadows 40.1 %, Highlights 14.0 %) 1800×1072 Export, 안 Δ **34.16** / 밖 0.38. 마스크 텍스처 **1.98 MB** (Grid 645×384×4×2) — 출력 해상도 기준으로 만들었다면 15.44 MB |
| 5 | 워크스페이스 A → B → A | 레이어 1개·Exposure +0.7·`adjustmentRevision` 2 복원, 커버리지 44.46 % 동일, Undo 이력 2/1 보존. Matte는 메모리 캐시에서 즉시 ready(모델 미실행) |
| 6 | 레시피 저장·복원 | Schema 12로 1개 레이어 저장 → Live Matte와 레이어를 지운 뒤 적용 → 레이어·Exposure 0.7 복원, Matte **`sessionReused: true`**(결과 캐시, 2차 추론 없음), 커버리지 44.46 % |
| 7 | 모바일 반복 생성·삭제 | 10회 생성→삭제: 레이어 1→0, **Upload 10 / Release 10**(누적 없음), JS Heap 35~45 MB 대역에서 일정, 페이지 오류 0 |

### 대표 화면 (전체 해상도 원본은 `/workspace/downloads/agpilot0007-hf041/`)

| 전환 직후(B, 마스크 없음) | Upright 전 B&W 마스크 | Upright 후 B&W 마스크 | 모바일 반복 |
| --- | --- | --- | --- |
| ![switch](./hf-04/assets/hf041/shots/uat1-switch.png) | ![before](./hf-04/assets/hf041/shots/uat2-before-upright.png) | ![after](./hf-04/assets/hf041/shots/uat2-after-upright.png) | ![mobile](./hf-04/assets/hf041/shots/uat7-mobile-repeat.png) |

## 9. 검증

- `npx tsc --noEmit` **통과**
- 변경 범위 단위 검사 **124건 통과 / 16 파일**
  - 신규 `tests/mask-layer-hf041.test.ts` (12건): Invert-전체선택 방지, 마테 없는 레이어, 사진 전환 후 늦게 도착한 결과 폐기, 무효화 후 진행률/오류 폐기, 조정값만 바뀔 때 알파 버퍼 재사용, 선택·투영·마테 변경 시 재컴파일, 다른 사진 Matte 차단, Alpha/Adjustment revision 분리, 레시피 호환
  - 신규 `tests/workspace-mask-restore.test.ts` (1건): A→B→A에서 레이어·보정·Undo/Redo 복원
  - 기존 `mask-layers`·`mask-layer-store`·`local-mask-raster`·`masks-limits`·`maskBridge`·`workspacePerPhotoState`·`workspaceSession`·`render-target-binding`·`localStageSeam`·`lens-photo-state`·`subject-matte`·`matte-session-lifecycle`·`exportModalCancel` 통과
- Production Build: `npm run build` **1회 통과** (`tsc && vite build`, 27.3 s, PWA 프리캐시 56개)
- 대상 UAT 7종: 위 표. `measurements.json`의 `errors` 배열 **0건**

## 10. 확인하지 못한 것 (04.1 추가)

1. **실기기 미검증**: 여전히 컨테이너 Chromium(소프트웨어 GL)입니다. iOS WebKit 메모리 압박·발열, 실제 GPU에서의 Bilinear 마스크 경계는 실기기 확인이 필요합니다.
2. **저해상도 텍스처 경계 품질의 주관 평가**: Grid 384를 GPU 양선형으로 확대하는 방식은 기존 Canvas 고품질 확대와 픽셀 수준에서 동일하지 않습니다. UAT는 마스크 안/밖 Δ로 정합성을 확인했지, 미적 경계 품질을 블라인드 비교하지 않았습니다.
3. **타일 Export × 마스크**: 04.1에서도 미지원입니다(렌더 표면 할당 전에 거부). 타일마다 프레임 전역 마스크를 잘라 넣는 작업은 남아 있습니다.
4. **데스크톱 WebGPU 512 경로**: Subject 마테는 이 컨테이너에서 모바일 WASM 경로로만 실측했습니다(04와 동일).
5. **30회 슬라이더 계측의 범위**: 프리뷰 렌더 기준입니다. Export는 별도 렌더러·별도 1회 컴파일이라, Export 자체의 업로드 횟수는 계측 대상이 아닙니다.
6. **메모리 수치**: `performance.memory.usedJSHeapSize`는 브라우저가 거칠게 보고합니다(35.1 MB 일정). GPU 텍스처 메모리는 Grid 크기로 계산한 값이며 드라이버 실제 사용량은 아닙니다.

---

# WO-HF-04.2 — Object Selection (Rectangle + GrabCut + Interactive Refinement)

- 브랜치: `feature/hf-04-hybrid-local-masking` (기준 `68435e9` — HF-04.1 완료 지점)
- `main`·`beta` 병합·배포 없음. HF-04.3(Semantic Segmentation) 착수 없음
- 측정 원본: [`assets/hf042/measurements.json`](./hf-04/assets/hf042/measurements.json)
- 생성 명령: `node tools/qa/hf042-uat.mjs --out docs/uat/hf-04/assets/hf042 --shots /workspace/downloads/agpilot0007-hf042`
- 사진: HF-04와 같은 실사진 — 인물 `docs/hf-02/assets/source/case3-portrait-foreground.jpg`(854×1280), 호수·보트 `/workspace/hf04-photos/landscape.jpg`(1800×1200). 합성 이미지·목업 없음
- 모든 이미지는 **제품 코드 경로**로 생성했습니다. 사각형은 사진 위 실제 포인터 드래그(모바일은 터치 드래그), ± 힌트는 실제 브러시 드래그, "Actual Export" 열은 Export 다이얼로그가 부르는 것과 같은 `prepareExportImage`입니다.

## 11. 무엇을 만들었나

| 영역 | 구현 |
| --- | --- |
| 계약 | `MaskObjectSource` — `type: 'object'`, `algorithm: 'grabcut'`, `rect`(source NIS), `components`, `iterations`, `edgeSensitivity`, `foregroundStrokes[]`, `backgroundStrokes[]`. 기존 소스와 똑같이 `add/subtract/intersect`로 레이어에 접히고, `revision`(알파) / `adjustmentRevision`(보정) 분리 규칙을 그대로 따릅니다 |
| 알고리즘 | `src/engine/local/grabcut.ts` — 순수 TypeScript. OpenCV.js **없음**, 추가 의존성 **0개**. GMM(전경·배경 각 5성분, 완전 3×3 공분산, 결정적 k-means 초기화) → 데이터 항(로그 우도비) → 4-이웃 대비 민감 스무드니스 → **Dinic 최소컷** → 재적합 3회 |
| 좌표계 | 사각형·힌트·스트로크 전부 source NIS. `frameProjection`(output→source)으로 읽고, 화면에 그릴 때는 `src/engine/geometry/projectionInverse.ts`로 역투영(4점 호모그래피)합니다. Guided Upright·크롭·줌·팬 후에도 같은 내용 위에 남습니다 |
| 경계 정합 | 컷은 사각형 영역만 계산하고, 결과를 마스크 그리드로 업샘플한 뒤 **루마 유도 필터**(guided filter, r=2)로 실제 사진 에지에 붙입니다. 컷이 확신하는 곳(0/1)은 그대로 두고 경계의 애매한 구간만 끌어옵니다 |
| UI | Create Mask에 **Object selection** 추가(6번째), 사진 위 **사각형 드래그 + 코너 핸들 4개**, 도구 4종(**Rect / Foreground + / Background − / Brush**), ± 힌트 스트로크 표시(초록/빨강), Edge sensitivity·Refine passes·Hint brush size 슬라이더, 힌트 실행취소·전체 지우기 |
| 성능 규칙 | 작업 해상도는 **사각형**이 결정합니다(그리드에서 사각형 짧은 변 96셀 유지, 노드 상한 24,000). 사각형 주변 영역만 계산하므로 비용이 사진 크기가 아니라 객체 크기에 비례합니다. 알파는 `alphaKey`로 캐시되어 슬라이더 이동·프리뷰/Export 분기에서 다시 풀지 않습니다 |
| 호환 | 새 소스 타입 추가만으로 레시피 스키마 12·워크스페이스 세션·Undo/Redo·Apply/Cancel/Reset·레시피 저장/복원이 그대로 동작합니다(하위 호환 유지). 384 그리드 텍스처·3단 리비전·모바일 44 px 규칙도 기존 경로 그대로 |

## 12. 대상 UAT 1~5 결과

| # | 무엇을 | 측정 | 결과 |
| --- | --- | --- | --- |
| 1 | 인물 사진, 머리 둘레 사각형 드래그 | 커버리지 / 사진 자체 화소 분류 | 커버리지 **18.2 %**(머리+머리카락). 마스크 **안** 초록(잎) 비율 **0.05 %**, 마스크 **밖** 초록 비율 62.1 % — 잎을 실제로 배제 |
| 2 | 호수 사진, 보트 사각형 + ± 힌트 | 힌트 지점의 알파 값 | 기준 1.15 % → − 힌트 **0.56 %**(힌트 지점 1 → **0**), + 힌트 **0.86 %**(힌트 지점 0 → **1**) |
| 3 | Object 마스크 + Exposure +0.9 / Saturation +45, 원본 해상도 Export | 1800×1200 On/Off 픽셀 차 | 마스크 안 평균 Δ **41.31**, 마스크 밖 평균 Δ **0.016** |
| 4 | Object 마스크 → Guided Upright(4.09°/1.95°, 크롭 93 %) | 1735×1157 Export + 커버리지 | 커버리지 1.15 % → **1.29 %**(같은 보트 위로 이동), Export 안 Δ **42.61** / 밖 Δ **0.018** |
| 5 | 모바일 390×844, 터치 드래그 | 터치 타깃 / 해 | Object 119×**45**, Rect 85×**44**, Foreground 85×**44**, Background 85×**44**, Apply 51×**44**, Cancel 75×**44** px. 컷 **391 ms**, 커버리지 1.15 % |

- **마스크 밖 Δ 0.016 / 0.018**은 8-bit 반올림 수준입니다. 객체 마스크가 원본 해상도 Export에 그대로 적용되고, 마스크 밖은 필름 렌더링이 그대로 유지된다는 뜻입니다.
- UAT 2의 힌트 지점은 사진에서 읽은 좌표입니다: − 힌트 (0.330, 0.795) = 선체 아래 물(번짐), + 힌트 (0.428, 0.706) = 선미 끝. 힌트를 칠한 자리에서 알파가 정확히 뒤집혔습니다.
- UAT 4는 **투영 정합성** 검사입니다. 사각형은 source NIS에 저장되므로 Upright 후에도 같은 내용(보트)에 남고, 컷이 새 투영에서 다시 풀리기 때문에 커버리지가 미세하게(1.15 → 1.29 %) 달라집니다.

### 알고리즘·성능 실측

| 케이스 | 작업 그리드 | 노드 | 아크 | 회차 | 컷 시간 |
| --- | --- | --- | --- | --- | --- |
| 1 인물(머리) | 133×167 | 11,520 | 91,728 | 3 | **355 ms** |
| 2 보트(기준) | 200×135 | 8,855 | 70,456 | 3 | **258 ms** |
| 2 보트(− 힌트) | 200×135 | 7,373 | 58,454 | 3 | **146 ms** |
| 2 보트(+ 힌트) | 200×135 | 6,689 | 52,862 | 3 | **151 ms** |
| 5 모바일 보트 | 199×152 | 11,040 | 87,898 | 3 | **392 ms** |

- 마스크 그리드 텍스처는 Export 1800×1200에서도 **884,736 B**(576×384×4) 한 장입니다. 마스크를 Export 해상도로 올리지 않습니다(HF-04.1 FIX-04 그대로).
- 시간은 컨테이너 Chromium(소프트웨어 GL) 기준이며, 컷은 사각형/힌트를 **확정할 때 한 번**만 돕니다. 슬라이더 이동·프리뷰 전환은 캐시된 알파를 씁니다.

## 13. 대표 화면 (전체 해상도 원본은 `/workspace/downloads/agpilot0007-hf042/`)

| 인물: 사각형 + 오버레이 | 인물: B&W 마스크 |
| --- | --- |
| ![portrait](./hf-04/assets/hf042/hf042-01-portrait-overlay.png) | ![alpha](./hf-04/assets/hf042/hf042-02-portrait-alpha.png) |

| 보트: − 힌트로 물 번짐 제거 | Guided Upright 후에도 같은 보트 |
| --- | --- |
| ![minus](./hf-04/assets/hf042/hf042-04-boat-minus-hint.png) | ![upright](./hf-04/assets/hf042/hf042-08-upright-overlay.png) |

| 모바일 390×844 (Object 도구 4종, 44 px) |
| --- |
| ![mobile](./hf-04/assets/hf042/hf042-10-mobile-panel.png) |

- 사각형은 점선, 코너 핸들 4개, ± 힌트는 초록/빨강 스트로크로 표시됩니다.
- 모바일에서 Details 토글이 우하단 테마 버튼에 가려지던 문제를 이번에 고쳤습니다(토글을 바 왼쪽으로 이동).

## 14. 검증

- `npx tsc --noEmit` **통과**
- 신규 `tests/mask-object-selection.test.ts` **20건 통과**: 계약 normalize/validate(사각형 클램프·잘못된 값 거부·힌트 상한), 사각형 기하(드래그 방향 무관·프레임 클램프·코너 리사이즈), GrabCut(합성 장면 분리·결정성), 마스크 그리드 소스(IoU > 0.9·래스터라이저 전체 경로·±힌트가 경계를 뒤집음·사각형 없을 때 0), 투영 정합(이동·원근 워핑 왕복), 역투영(항등·이동·원근), 스토어(도구 무장·리비전 분리·힌트 추가/실행취소/지우기·레시피 왕복), 384 그리드 시간 예산
- 마스크 관련 기존 검사 **118건 통과**(`mask-layer-hf041`·`mask-layers`·`mask-layer-store`·`local-mask-raster`·`mask-raster-brush`·`maskBridge`·`workspace-mask-restore`·`masks-limits`·`recipeCompat`·`recipeStore`)
- 전체 단위 검사: **896건 통과 / 2건 skip**. `rawDevelopDelta`·`rawMemory`·`rawParity`·`rawRedevelop`·`rawSourceDecoder` 5개 스위트는 이 컨테이너의 `node_modules`가 다른 체크아웃을 가리키는 심볼릭 링크라 flashraw `.wasm?url` 로딩이 거부되어 **기준 커밋 `68435e9`에서도 동일하게 실패**합니다(변경과 무관, 확인함)
- Production Build: `npm run build` **1회 통과** (`tsc && vite build`, 24.8 s, PWA 프리캐시 56개)
- 대상 UAT 1~5: 위 표. `measurements.json`의 `errors` 배열 **0건**

## 15. 확인하지 못한 것 (04.2 추가)

1. **실기기 미검증**: 컨테이너 Chromium(소프트웨어 GL)입니다. iOS Safari/WebKit에서 384 그리드 컷 355 ms가 실제로 얼마인지, 발열·메모리 영향은 실기기 확인이 필요합니다.
2. **경계 품질의 주관 평가**: 마스크 안/밖 수치로 정합성은 확인했지만, 머리카락 끝단 같은 미세 경계의 미적 품질을 블라인드 비교하지 않았습니다. 그리드가 384라 머리카락 한 올 수준의 분리는 구조적으로 불가능하고, 그 부분은 Brush/+힌트의 몫입니다.
3. **느슨한 사각형**: 사각형이 객체보다 크게 잡히면(박스의 35 % 이하만 객체) 컷이 객체 일부만 잡습니다. GrabCut의 원래 성질이고, UAT 2에서 − 힌트로 교정되는 것을 확인했지만 "박스를 얼마나 타이트하게"에 대한 안내 문구·자동 축소는 넣지 않았습니다.
4. **다중 객체**: 레이어당 Object 소스 1개입니다. 한 사진에서 객체 여러 개는 레이어를 나눠 잡는 방식이며, 한 번의 컷으로 여러 인스턴스를 나누는 기능은 없습니다(HF-04.3 이후).
5. **의미 기반 선택 없음**: 이번 단계는 색·경계 기반 GrabCut입니다. "고양이"처럼 클래스로 고르는 기능은 HF-04.3(Semantic Segmentation) 범위이며 착수하지 않았습니다.
6. **타일 Export × 마스크**: 04.1과 동일하게 미지원입니다.
