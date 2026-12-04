# WO-HF-03 — Guided Upright / Perspective Straightening · 검수 갤러리 & UAT

- 브랜치: `feature/hf-03-guided-upright` (분기 기준 `origin/beta` @ `7586a6b`, HF-02 머지 이후)
- `main`·`beta` 머지·배포 없음
- 이 문서의 모든 이미지는 **제품 코드 경로**로 생성했습니다. 목업이 아닙니다.

## 1. 무엇을 만들었나

| WO | 구현 |
| --- | --- |
| WO-01 UI | PC·모바일 공통 `Geometry` 진입점(`PhaseTools` 경유) 하나에 **Guided Upright만** 노출. `FEATURE_VISIBILITY.guidedUpright = true`, legacy `geometry`·`localMasks`는 계속 `false`. 캔버스 위 가이드 오버레이(양 끝점 드래그, 선 이동, `touch-action:none` + 포인터 캡처로 스크롤·팬 충돌 차단), Vertical/Horizontal, Before/After, Apply/Cancel/Reset, Constrain crop, Keep aspect, Undo/Redo |
| WO-02 엔진 | `guides → 소실점 추정 → 4점 제약 호모그래피 → 역매핑 → 리샘플 → 유효영역 Crop`. 단순 회전·전단이 아닌 사영 변환. 평행(무한대 소실점) 안정 처리, 이미 정렬된 경우 변환 스킵, 과도 왜곡·퇴화·뒤집힘 검증 |
| WO-03 Crop·화질 | Constrain crop ON이면 유효영역 최대 내접 직사각형 자동 Crop, OFF면 변환 전체와 빈 영역 표시. 원본 종횡비 강제 여부는 별도 정책(`Keep aspect`)으로 분리. 프리뷰·전체 Export·타일 Export가 **같은 행렬** 사용, 원본 해상도 Export, 워프 리샘플 1회, 비파괴 |
| WO-04 엔진 연동 | 기존 Q02 광학 스테이지에 행렬만 공급 → AI 재추론 없음. 마테·깊이를 같은 역매핑으로 교정 프레임에 투영해 Case D 정합성 확보. 기준선·행렬·Crop을 사진별 저장(레시피 스키마 11) |
| WO-05 모바일 | 결정론적 수학 + 기존 WebGL2 경로만 사용. 신규 AI 모델·OpenCV.js 없음. 행렬이 바뀔 때만 재계산(해 캐시 1엔트리), 프리뷰 해상도 정책 유지, 원본 해상도는 Export 단계. 기존 Subject Matte/Depth 모델·CoC·PSF 엔진 무수정 |

### 처리 순서에 대한 판단 (브리프와의 차이 1건)

브리프는 `… → PSF Rendering → Guided Upright Transform → Crop`을 명시했습니다. 이 코드베이스는 기하·광학 워프를 **source stage**(색 처리·PSF 이전)에서 수행하도록 계약이 고정돼 있고, 그 덕분에 프리뷰·전체 Export·타일 Export가 같은 경로를 씁니다. PSF 뒤로 옮기면 합성된 프레임을 다시 워프하는 전해상도 2차 패스가 필요하고, 타일 Export와 마테 좌표 규약을 함께 재설계해야 하며 **기존 PSF 엔진 무수정** 조건과 충돌합니다.

그래서 워프는 기존 광학 스테이지에 두고, WO-04가 실제로 요구하는 "누끼/심도 좌표계 불일치 금지"는 마테·깊이를 같은 행렬로 교정 프레임에 투영하는 방식으로 해결했습니다(Case D 수치 참고). 결과적으로 색 처리는 워프된 픽셀에 적용되고 Crop은 마지막 단계로 유지됩니다.

## 2. 케이스 요약

측정값은 `assets/summary.json` 원본입니다. **잔여 각도는 해가 스스로 뱉은 값이 아니라, 장면의 정답(건물의 실제 수직선·지평선)을 교정 후 프레임에서 다시 측정한 값**입니다.

| 케이스 | 모드 | 교정 전 기울기 | 교정 후 잔여 | 두 선 평행도 | Crop 유지율 | 유효영역 | 출력 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A 건축물 수직(강한 키스톤) | Vertical | −7.05° / +7.05° | **0.00° / 0.00°** | 0.00° | 74.4 % | 93.6 % | 828×547 |
| B 기울어진 지평선(4°) | Horizontal | −4.00° / −4.00° | **0.00° / 0.00°** | 0.00° | 79.1 % | 96.7 % | 854×480 |
| C 이미 정렬된 사진 | Vertical | 0.00° / 0.00° | — | — | 100 % | 100 % | 960×634 (변환 스킵) |
| D Lens Blur 마테 정합성 | Vertical | −5.30° / +5.30° | 0.00° / 0.00° | 0.00° | 79.6 % | 95.2 % | 856×565 |

- **A**: 소실점 (0, −2.56) — 프레임 위쪽에 실제로 수렴하는 키스톤. 교정 후 건물 수직선의 잔여 오차 0.00°.
- **B**: 두 기준선이 평행해 소실점이 무한대인 경우(평행선 처리 경로). 지평선이 정확히 수평.
- **C**: 이미 수직이면 **변환이 만들어지지 않고 리샘플도 하지 않습니다**(`skipped`). Crop도 100 %.
- **D**: 초점 마테 경계와 피사체 경계의 거리(px).

### Case D — 마테 경계 정합성

| 마테 | 평균 오차 | 최대 오차 | 측정 행 수 |
| --- | --- | --- | --- |
| 원본 좌표계 마테를 그대로 사용(교정 전 동작) | 12.7 px | 106 px | 113 |
| 같은 행렬로 교정 프레임에 투영 | **1.4 px** | 44 px | 113 |

최대 44 px 한 행은 피사체 오른쪽 경계가 창 밴드와 겹치는 행으로, 두 그레이디언트가 서로 다른 특징을 잡은 경우입니다. 평균 1.4 px는 마테 격자(320²) 양자화 한계 수준입니다.

## 3. 케이스별 이미지

### Case A — 건축물 수직 원근

| 원본 | 기준선 지정 | 교정 결과(Crop ON) |
| --- | --- | --- |
| ![original](./hf-03/assets/case-a-keystone-vertical/01-original.png) | ![guides](./hf-03/assets/case-a-keystone-vertical/02-guides.png) | ![corrected](./hf-03/assets/case-a-keystone-vertical/03-corrected.png) |

| Crop 사각형 + 빈 영역 | Constrain crop OFF |
| --- | --- |
| ![crop rect](./hf-03/assets/case-a-keystone-vertical/04-crop-rect-and-empty-area.png) | ![crop off](./hf-03/assets/case-a-keystone-vertical/05-crop-off.png) |

Preview(960 px) · Export(2×) · 차이(×4 강조):

![preview vs export](./hf-03/assets/case-a-keystone-vertical/06-preview-vs-export.png)

### Case B — 기울어진 지평선

| 원본 | 기준선 지정 | 교정 결과 | Crop 사각형 |
| --- | --- | --- | --- |
| ![original](./hf-03/assets/case-b-tilted-horizon/01-original.png) | ![guides](./hf-03/assets/case-b-tilted-horizon/02-guides.png) | ![corrected](./hf-03/assets/case-b-tilted-horizon/03-corrected.png) | ![crop](./hf-03/assets/case-b-tilted-horizon/04-crop-rect-and-empty-area.png) |

### Case C — 이미 정렬된 사진 (변환 스킵)

| 원본 | 기준선 지정 | 결과(원본과 동일, 리샘플 없음) |
| --- | --- | --- |
| ![original](./hf-03/assets/case-c-already-upright/01-original.png) | ![guides](./hf-03/assets/case-c-already-upright/02-guides.png) | ![corrected](./hf-03/assets/case-c-already-upright/03-corrected.png) |

### Case D — Subject Matte + CoC 경계 정합성

| 원본(피사체 포함) | 기준선 지정 | 교정 결과 |
| --- | --- | --- |
| ![original](./hf-03/assets/case-d-lens-blur-boundary/01-original.png) | ![guides](./hf-03/assets/case-d-lens-blur-boundary/02-guides.png) | ![corrected](./hf-03/assets/case-d-lens-blur-boundary/03-corrected.png) |

| 원본 좌표계 마테 | 교정 프레임에 투영한 마테 |
| --- | --- |
| ![matte](./hf-03/assets/case-d-lens-blur-boundary/04-matte-source.png) | ![projected](./hf-03/assets/case-d-lens-blur-boundary/05-matte-projected.png) |

## 4. PC / 모바일 UI (실제 앱, 개발 서버)

`node tools/qa/hf03-ui-capture.mjs --base http://localhost:5188 --out <dir>` 로 캡처했습니다. 실제 앱에 사진을 업로드하고, **실제 포인터 드래그**로 두 기준선을 그린 뒤 찍은 화면입니다.

| PC — 사진 열고 Geometry 패널 | PC — 첫 기준선 | PC — 두 번째 기준선 후 자동 교정 |
| --- | --- | --- |
| ![pc1](./hf-03/assets/ui/pc-01-editor.png) | ![pc2](./hf-03/assets/ui/pc-02-first-guide.png) | ![pc3](./hf-03/assets/ui/pc-03-corrected.png) |

| PC — 패널 | PC — Before/After | PC — Constrain crop OFF |
| --- | --- | --- |
| ![panel](./hf-03/assets/ui/pc-04-panel.png) | ![before after](./hf-03/assets/ui/pc-06-before-after.png) | ![crop off](./hf-03/assets/ui/pc-07-crop-off.png) |

| 모바일 — Tools 시트 | 모바일 — 교정 결과 | 모바일 — 패널 |
| --- | --- | --- |
| ![m1](./hf-03/assets/ui/mobile-02-tools-sheet.png) | ![m3](./hf-03/assets/ui/mobile-03-corrected.png) | ![m4](./hf-03/assets/ui/mobile-04-panel.png) |

패널이 표시한 값(캡처 시 실제 값): `Line 1 −7.05° → 0.00° · Line 2 7.05° → 0.00° · Parallel 0.00° · Crop kept 74 %`, 가이드 오버레이 `data-guides="2"`, 페이지 오류 0건.

## 5. 검증

- `npx tsc --noEmit` **통과**
- 단위 검사 전체: `npx vitest run` — **826건 중 805 통과 / 21 skip / 0 실패**, 100개 파일 중 96 통과 · 4 skip (`tests/q04Perf` 제외, 설정 그대로)
  - 신규 `tests/guided-upright.test.ts` 21건: 궤도/평행/이미 정렬/짧은 선/각도 초과/강한 키스톤(뒤집힘 없음)/멱등 재해/역행렬, Crop 내접·종횡비 정책·프레임 클립
  - 신규 `tests/guided-upright-store.test.tsx` 16건: 한 번의 Undo로 되돌아가는 적용, 라이브 프리뷰가 이력에 안 남음, Reset, 사진 전환, 레시피 v11 왕복, 마테 투영(픽셀 검증), 패널 동작
  - 레시피 스키마 11 도입에 따른 기존 계약 검사 갱신: `CURRENT_SCHEMA_VERSION === RECIPE_SCHEMA_MAX`, "미래 버전 거부" 검사는 `RECIPE_SCHEMA_MAX + 1` 사용 (10/11 하드코딩 제거)
- 갤러리: `HF03_OUT=docs/uat/hf-03/assets npx vitest run tools/qa/hf03-upright-gallery.test.ts` — 4개 케이스 전부 통과, Case D 정합성 단정(투영본이 원본 마테보다 평균 오차 작음, 4 px 미만) 포함

## 6. 확인하지 못한 것 (정직하게)

1. **실기기 미검증**: 아이폰/안드로이드 실기기에서의 터치 드래그 감도, 스크롤 충돌, 발열은 확인하지 못했습니다. 컨테이너의 Chromium(소프트웨어 GL)만 사용했습니다.
2. **`npm run build` 미실행**: 이 컨테이너는 `RLIMIT_DATA` 2 GiB로 Vite 번들 단계에서 V8 힙이 멈춥니다(HF-02 때와 동일한 환경 제약). 병합 전 로컬/CI 1회 확인이 필요합니다.
3. **E2E 스펙 미추가**: UI 캡처는 스펙이 아니라 `tools/qa/hf03-ui-capture.mjs` 실행으로 만들었습니다. Playwright 정식 스펙(`tests/e2e/guided-upright.spec.ts`)은 이번 범위에 넣지 않았습니다.
4. **타일 Export 실측 미확인**: 타일 경로가 같은 행렬을 쓰는 것은 코드 경로로 확인했지만, 6000 px 실측 타일 이음매는 확인하지 못했습니다.
5. Case A~D는 **정답을 아는 합성 장면**입니다. 실제 건축 사진으로의 주관적 품질 평가는 별도입니다.

---

# WO-HF-03.1 — Guided Upright Final Correction (FIX-01 ~ FIX-04)

- 기준선: `cd6679e` (`feature/hf-03-guided-upright`, WO-HF-03 산출물)
- 이번 브랜치: `feature/hf-03-1-upright-correction` — `cd6679e` 위에서 이어서 작업
- 엔진·프레임 투영 아키텍처는 그대로. Subject Matte / Depth / CoC / PSF 엔진 무수정, Local Masks는 계속 Hide.
- 아래 실사진은 **합성 장면이 아니라 공개 라이선스 실제 사진**이며, 앱에 업로드해 화면에서 직접 기준선을 드래그한 결과입니다.

## FIX-01 — Guide Direction Independence

### 무엇이 틀렸나

브리프의 첫 항목은 "기준선 시작점·끝점 순서와 기준선 입력 순서에 관계없이 같은 교정"입니다. 재현해 보니 실제로 달랐습니다.

| 입력 | 기존 결과 |
| --- | --- |
| 선1 위→아래, 선2 위→아래 | 정상 교정 |
| 선1 아래→위 (같은 선을 반대로 그림) | `degenerate`(교정 거부) |
| 두 선 모두 반대로 그림 | `degenerate` / `excessive-warp` |

원인은 두 가지였습니다.

1. **대응점 순서 불일치**: 교정 목표점은 "각 선의 중점 + 축 방향 ±길이/2"로 대칭 생성되는데, 원본 끝점은 사용자가 그린 순서 그대로 대응시켰습니다. 선을 반대로 그리면 목표의 두 점과 원본의 두 점이 **엇갈려** 대응되어, 같은 선이 180° 뒤집힌 변환이 되어 버립니다.
2. (같은 뿌리) **회전된 프레임**: 회전 90°/270°에서 축 방향이 소스 좌표계에서 반대로 향하기 때문에 같은 엇갈림이 생겨, 회전된 사진은 정상적인 기준선으로도 교정이 거부됐습니다(이번에 함께 해결).

### 어떻게 고쳤나 — `src/engine/geometry/guidedUpright.ts`

- `canonicalGuides()`: 각 기준선을 축 방향으로 정렬(수직은 위→아래, 수평은 좌→우)하고, 두 선을 위치(수직: 중점 x, 수평: 중점 y)로 정렬합니다. **여덟 가지 순서 조합이 같은 입력으로 정규화**됩니다.
- 목표점 생성 시 `along = (선 시작점 − 중점)·축방향`의 부호를 사용해, 목표의 시작점이 **사용자가 그린 선의 시작점과 같은 쪽**에 놓이도록 대응을 고정합니다.
- 패널의 "Line 1/Line 2"는 사용자가 그린 순서로 되돌려 표시합니다(`byGuide`).

### 증빙 — `tests/guided-upright-direction.test.ts` (14건)

정확한 행렬(소수 9자리)·Crop 사각형·평행도·유효 quad가 8가지 순서 조합에서 **완전히 동일**함을 확인합니다.

| 케이스 | 조합 | 결과 |
| --- | --- | --- |
| 건축 수직, 가로 프레임 | 8가지 | 동일 |
| 건축 수직, 프레임 90° 회전(수평 축) | 8가지 | 동일 |
| 건축 수직, 프레임 270° 회전(수평 축) | 8가지 | 동일 |
| 건축 수직, 상하 반전(180°) | 8가지 | 동일 |
| 수평(간판), 가로 프레임 | 8가지 | 동일 |
| 수평(간판), 90°/270° 회전 | 각 8가지 | 동일 |
| 평행 지평선(무한대 소실점) | 8가지 | 동일 |
| 이미 수직인 프레임 | 8가지 | 동일(변환 스킵 유지) |

추가로 **가까이 붙은 거의 평행한 두 선**에서 4점 사영이 병적(ill-conditioned)이 되어 프레임 전체가 화면 밖으로 튀던 문제를 확인했습니다(세로 인물 사진에서 두 나무 기둥 사이 0.06 간격 → 코너가 x=3.4까지 이동). 이 경우 4점 해가 가드(코너 범위·볼록성·자코비안)를 통과하지 못하면 **두 선이 합의하는 평균 기울기만큼의 회전**으로 대체합니다. 근거리 평행선에서 정직한 교정은 회전이기 때문이고, 반대로 간판처럼 프레임을 가로지르는 수렴선은 4점 사영이 안정적으로 풀려 그대로 사용합니다.

## FIX-02 — Mobile Editing UX

| 요구 | 구현 |
| --- | --- |
| Geometry 편집 중 전용 이미지 편집 모드 | `guidedUpright.active`이면 `MobileControls`가 필름 캐러셀·조정 시트를 내리고 **전용 편집 바**(`mobile-upright-editor`)를 일반 흐름에 렌더 → 사진 영역이 줄어들 뿐 가려지지 않음 |
| Adjustment Sheet가 이미지·기준선을 가리지 않음 | 편집 진입 시 시트를 닫고, 편집 중에는 시트를 열 수 없음(바로 대체). 측정: 편집 전 시트가 사진 영역 637 px 중 **283 px(44%)**를 덮음 → 편집 중 **0 px** |
| 사진 전체가 화면에 Fit | 편집 진입 시 모바일에서 줌·팬을 1.0 / (0,0)으로 리셋. 실측: 핀치로 **310 %**까지 확대한 사진이 편집 진입과 동시에 **100 %**로 돌아왔고, 사진은 상단 56 px부터 바 위까지 전체 표시(`photoAboveBar: true`) |
| 기준선 양 끝점 터치 조작 영역 | 터치(pointer: coarse)에서 히트 반경 22 → **30 px(지름 60 px)**, 선 히트 18 → 24 px. 핸들은 viewBox 단위 원 대신 **픽셀 크기 DOM**(30 px)으로 그려 종횡비에 늘어나지 않음 |
| Apply / Cancel / Reset 접근성 | 최소 높이 **44 px** 버튼을 바 안에 고정, 스크롤 없이 뷰포트 안(`insideViewport: true`) |
| 상세 수치 접기(collapsible) | 기본 **접힘**. `Details`(44 px) 토글로 잔여 각도·평행도·Crop 유지율·Before/After·Crop 정책을 바 **위로** 펼침(높이 195 px, 펼쳐도 기준선 영역과 겹치지 않음: overlay bottom 494 < details top 534) |

| 모바일 — 편집 전(시트가 사진 44%를 덮음) | 모바일 — 전용 편집 모드 | 모바일 — 터치로 기준선 2개 |
| --- | --- | --- |
| ![before](./hf-03/assets/uat-real/mobile/mobile-02-adjustment-sheet.png) | ![mode](./hf-03/assets/uat-real/mobile/mobile-03-upright-mode.png) | ![touch](./hf-03/assets/uat-real/mobile/mobile-04-guides-touch.png) |

| 모바일 — 확대(310%) 후 편집 진입 시 Fit 복귀 | 모바일 — 상세 수치 펼침 | 모바일 — Apply 결과 |
| --- | --- | --- |
| ![zoom reset](./hf-03/assets/uat-real/mobile/mobile-08-zoom-reset.png) | ![details](./hf-03/assets/uat-real/mobile/mobile-05-details.png) | ![applied](./hf-03/assets/uat-real/mobile/mobile-06-applied.png) |

| 모바일 — 상세 수치 펼침 | 모바일 — Apply 결과 | 모바일 — Cancel 복원 |
| --- | --- | --- |
| ![details](./hf-03/assets/uat-real/mobile/mobile-05-details.png) | ![applied](./hf-03/assets/uat-real/mobile/mobile-06-applied.png) | ![cancel](./hf-03/assets/uat-real/mobile/mobile-07-cancelled.png) |

측정값(Chromium 390×844, 터치): 기준선 핸들 30 px(히트 지름 60 px), Apply/Cancel/Reset 모두 44 px, 사진 전체가 바 위에 표시(`photoAboveBar: true`), 페이지 오류 0건.

PC 패널도 같은 규칙입니다 — 상세 수치를 접어도 Apply/Cancel/Reset은 남고, 편집 중에는 Undo/Redo가 잠깁니다(트랜잭션 소유).

| PC — 편집 중(draft, Undo 잠김) | PC — 상세 접힘 | PC — Apply 후 |
| --- | --- | --- |
| ![pc draft](./hf-03/assets/uat-real/pc/pc-panel-draft.png) | ![pc collapsed](./hf-03/assets/uat-real/pc/pc-panel-collapsed.png) | ![pc applied](./hf-03/assets/uat-real/pc/pc-panel-applied.png) | 상세 수치는 기본 접힘이며, 펼친 상태에서 표시된 값은 `Line 1 1.15° → 0.00° · Line 2 4.85° → 0.00° · Parallel 0.00° · Crop kept 93%`입니다.

## FIX-03 — Edit Transaction

편집은 이제 **트랜잭션**입니다(`src/stores/editorStore.ts`).

| 동작 | 이전 | 지금 |
| --- | --- | --- |
| 편집 중 기준선 드래그·축 전환·Crop 정책 변경 | 조작마다 히스토리 push(여러 Undo 단계) | **draft**: 렌더만 갱신, 히스토리 불변 |
| Apply | 조작 수만큼 이력 | **정확히 1개** 엔트리(기준선 + Homography + Crop 원자적) |
| Cancel | 화면만 되돌리고 이력은 남음 | 진입 시점의 **guidedUpright·optical·geometry·history 배열·historyIndex·canUndo/canRedo**까지 그대로 복원 |
| 세션 중 Undo/Redo | 이력이 깨짐 | 차단(세션이 이력을 소유) |
| 변경 없는 Apply | 빈 이력 1개 | 이력 추가 없음 |
| Reset | 즉시 커밋 | 세션 중에는 draft 초기화, Apply가 결정 |

증빙 — `tests/guided-upright-store.test.tsx` (22건, 신규 6건 포함)

- draft 4회(선 1개 → 해 적용 → 축 전환 → 다른 선) 후에도 `history.length` 불변, Apply 후 `+1`
- Apply → Undo 1회로 기준선·행렬·Crop이 함께 사라지고, Redo로 함께 복원
- Cancel 후 `history` 배열이 **진입 시점과 동일 참조**, `historyIndex`·`canRedo`까지 복원(세션 전 대기 중이던 Redo도 그대로 동작)
- 변경 없는 Apply는 이력 0, Reset-in-session은 draft-only
- 반대로 그린 기준선(끝점 교환)으로 Apply해도 행렬 동일

## FIX-04 — Real Photo UAT

세 장 모두 **실제 사진**입니다. 앱에 업로드 → 화면에서 포인터로 기준선 2개 → Apply → Export 다이얼로그에서 실제 파일 생성.

| 케이스 | 사진 / 출처 | 기준선 | 패널 표시 | 결과 |
| --- | --- | --- | --- | --- |
| A 건물 수직 원근 | Hotel Henri, 24th St (Tdorante10, CC BY-SA 4.0) | 2개(Vertical) | −2.45° / 3.00° → **0.00° / 0.00°** · Parallel 0.00° · Crop 69% | 1061×1591 Export |
| B 비스듬한 간판 수평 | Senator Restaurant (Wiki.cullin, CC0) | 2개(Horizontal) | −12.15° / −11.23° → **0.00° / 0.00°** · Parallel 0.00° · Crop 83% | 1163×1418 Export |
| C 인물 + Lens Blur | Gion, Kyoto (Basile Morin, CC BY-SA 4.0) | 2개(Vertical) + Lens Blur | 1.15° / 4.85° → **0.00° / 0.00°** · Parallel 0.00° · Crop 93% | 1855×1237 Export |

### Case A — 건물 수직 원근

| 원본 | 기준선 | 교정 결과 | Export |
| --- | --- | --- | --- |
| ![a1](./hf-03/assets/uat-real/case-a-building-vertical/01-original.png) | ![a2](./hf-03/assets/uat-real/case-a-building-vertical/02-guides.png) | ![a3](./hf-03/assets/uat-real/case-a-building-vertical/03-corrected.png) | ![a4](./hf-03/assets/uat-real/case-a-building-vertical/04-export.jpg) |

### Case B — 비스듬한 간판의 수평 교정

| 원본 | 기준선(간판 상·하단) | 교정 결과 | Export |
| --- | --- | --- | --- |
| ![b1](./hf-03/assets/uat-real/case-b-sign-horizontal/01-original.png) | ![b2](./hf-03/assets/uat-real/case-b-sign-horizontal/02-guides.png) | ![b3](./hf-03/assets/uat-real/case-b-sign-horizontal/03-corrected.png) | ![b4](./hf-03/assets/uat-real/case-b-sign-horizontal/04-export.jpg) |

### Case C — 인물 + Lens Blur 적용 후 원근 교정

Lens Blur는 앱의 실제 경로로 적용했습니다: `Lens blur` 켜기 → `Auto subject` → 마테 생성(`Ready · 2.1% soft edge`, 320 grid) → 기준선 → Apply. 프리뷰·Export 모두 마테를 같은 행렬로 교정 프레임에 투영하므로, **교정 후에도 초점 인물은 선명하고 배경 보케가 피사체 경계를 따라갑니다.**

| Lens Blur 적용(교정 전) | 기준선 | 교정 결과(블러 유지) | Export |
| --- | --- | --- | --- |
| ![c0](./hf-03/assets/uat-real/case-c-person-lens-blur/00-lens-blur.png) | ![c2](./hf-03/assets/uat-real/case-c-person-lens-blur/02-guides.png) | ![c3](./hf-03/assets/uat-real/case-c-person-lens-blur/03-corrected.png) | ![c4](./hf-03/assets/uat-real/case-c-person-lens-blur/04-export.jpg) |

사진 출처·라이선스(각 저작자 표시):

- A: [File:24th Street 5th 6th Avs Mid 02 - Hotel Henri.jpg](https://commons.wikimedia.org/wiki/File:24th_Street_5th_6th_Avs_Mid_02_-_Hotel_Henri.jpg) — Tdorante10, CC BY-SA 4.0
- B: [File:Senator Restaurant neon sign and storefront - Toronto, Canada.jpg](https://commons.wikimedia.org/wiki/File:Senator_Restaurant_neon_sign_and_storefront_-_Toronto,_Canada.jpg) — Wiki.cullin, CC0
- C: [File:Portrait photograph of a walking woman wearing a red yukata with an oil-paper umbrella, in Gion, Kyoto, Japan.jpg](https://commons.wikimedia.org/wiki/File:Portrait_photograph_of_a_walking_woman_wearing_a_red_yukata_with_an_oil-paper_umbrella,_in_Gion,_Kyoto,_Japan.jpg) — Basile Morin, CC BY-SA 4.0
- 원본·기준선·교정 결과·Export는 위 표의 파일이며, 캡처 스크립트는 `tools/qa/hf03-1-uat-capture.mjs`(모바일: `tools/qa/hf03-1-mobile-check.mjs`), 원본 수치는 `assets/uat-real/summary.json`입니다.

## Release Gate

- **Production Build 1회**: `tsc && vite build` **성공**(exit 0, 14.96 s, `dist/` 189 MB, PWA precache 56). WO-HF-03에서 컨테이너 `RLIMIT_DATA` 2 GiB 때문에 실패했던 항목으로, `NODE_OPTIONS=--max-old-space-size=1400 --max-semi-space-size=64`로 V8 힙을 상한 안에 두면 통과합니다.
- 변경 범위 테스트만 수행(전체 스위트 반복 없음):
  - `tests/guided-upright-direction.test.ts` **14/14**
  - `tests/guided-upright-store.test.tsx` **22/22**
  - `tests/guided-upright.test.ts` **21/21** (기존)
  - `tsc --noEmit` **0 errors**
- 모바일 조작: 위 FIX-02 표의 Chromium 390×844 터치 측정값(시트 0 px 덮음, 버튼 44 px, 핸들 60 px 히트, 상세 기본 접힘).

## UNVERIFIED (실기기/환경)

1. **실기기(iOS Safari·Android Chrome) 미검증**: 터치 감도, 실제 시트 제스처, 발열은 컨테이너 Chromium으로만 확인했습니다.
2. **Lens Blur 마테 모델 경로**: 이 컨테이너에는 WebGPU 어댑터가 없어, 앱이 자체 폴백으로 쓰는 **CPU(WASM) U2-Netp 320** 경로로 Case C를 수행했습니다(앱 UI에 `Ready · 2.1% soft edge`, 진단에 `u2netp-320-fp32-compat / wasm` 표시). WebGPU에서 BiRefNet 512가 도는 경로는 이번에 실행하지 못했습니다.
3. **6000 px 타일 Export 이음매** 미실측(코드 경로상 같은 행렬 사용은 유지).
4. **실사진 주관 품질 평가**: 세 장 모두 실제 사진이지만, 다양한 촬영 조건(광각 왜곡·렌즈 왜곡)에서의 체감 품질은 별도 검수 대상입니다.
5. Case C의 인물 사진은 세로 인물 사진이 아니라 3:2 가로 사진(교토 골목)이며, 교정은 좌우 건물 수직선 기준입니다.
