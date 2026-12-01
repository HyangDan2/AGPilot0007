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
