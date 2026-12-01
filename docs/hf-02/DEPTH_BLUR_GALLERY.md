# WO-03 — 깊이 인식 블러 품질 검증 갤러리 (4개 대표 케이스 · 6종 비교)

- 브랜치: `feature/hf-02-depth-aware-blur` (main·beta 미병합)
- 목적: **기존 Subject(마테) 블러**와 **신규 Depth(하이브리드 광학) 블러**를 같은 사진·같은 파라미터로 나란히 비교한다.
- 산출물은 모두 **제품 코드 경로**로 생성했다: `refineMatteAlpha` → `planLensBlur`(Subject) / `planHybridLensBlur`(Depth) → `blurRgbaReference` → 셰이더와 같은 alpha 합성 규칙. 목업이 아니다.
- 깊이 모델: **Depth Anything V2 Small q4f16, 392²** (승인된 기본 티어).
- 엔진 설명: [`WO-03_DEPTH_AWARE_ENGINE.md`](./WO-03_DEPTH_AWARE_ENGINE.md)

공통 파라미터: f/1.8 · 7-blade · Blur amount 1.0 · edge feather 0.45 · export 품질(최대 64 taps) · 작업 해상도 640 px long edge. 초점면은 마테 대표 심도(중앙값), 대역은 클러스터 폭에서 자동 산출.

| 열 | 의미 |
| --- | --- |
| Original | 640 px로 줄인 원본 |
| Subject Matte | 앱이 쓰는 u2netp 320 마테를 `refineMatteAlpha`로 업샘플 (흰색 = 피사체) |
| Depth Map | Depth Anything V2 Small 392², 밝을수록 가까움 |
| CoC Map | 하이브리드 엔진이 계산한 픽셀별 흐림 원 직경(흰색 = 최대 흐림) |
| Subject blur (기존) | 마테 × PSF — 현재 제품 경로 |
| Depth blur (신규) | 마테 + 상대 심도 × PSF — 이번 구현 |

각 케이스의 `sheet.png`는 위 6종을 3×2로 붙인 비교 시트다(위 줄: Original·Matte·Depth, 아래 줄: CoC·Subject blur·Depth blur).

---

## 1. 인물 + 의자 (`case1-person-chair`)

벤치는 인물과 거의 같은 초점면인데 마테는 인물만 잡는다. Subject 블러는 벤치를 배경으로 밀어 흐리게 만들고, Depth 블러는 벤치를 초점 대역에 남긴다.

[![sheet](./assets/case1-person-chair/sheet.png)](./assets/case1-person-chair/sheet.png)

| Original | Subject Matte | Depth Map |
| --- | --- | --- |
| ![original](./assets/case1-person-chair/01-original.png) | ![matte](./assets/case1-person-chair/02-subject-matte.png) | ![depth](./assets/case1-person-chair/03-depth-map.png) |

| CoC Map | Subject blur (기존) | Depth blur (신규) |
| --- | --- | --- |
| ![coc](./assets/case1-person-chair/04-coc.png) | ![subject blur](./assets/case1-person-chair/05-subject-blur.png) | ![depth blur](./assets/case1-person-chair/06-depth-blur.png) |

자동 초점: 0.303 (인물) · 대역 0.35 · 최대 CoC 19.1 px · 36 taps.

---

## 2. 인물 + 손에 든 사물 (`case2-person-hand-object`)

컵을 든 인물. 마테는 컵 손잡이 일부를 놓치고, 주변 탁자·휴대폰은 배경으로 밀린다. Depth 블러는 컵을 인물과 같은 면으로 유지하고 탁자·휴대폰을 거리대로 흐린다.

[![sheet](./assets/case2-person-hand-object/sheet.png)](./assets/case2-person-hand-object/sheet.png)

| Original | Subject Matte | Depth Map |
| --- | --- | --- |
| ![original](./assets/case2-person-hand-object/01-original.png) | ![matte](./assets/case2-person-hand-object/02-subject-matte.png) | ![depth](./assets/case2-person-hand-object/03-depth-map.png) |

| CoC Map | Subject blur (기존) | Depth blur (신규) |
| --- | --- | --- |
| ![coc](./assets/case2-person-hand-object/04-coc.png) | ![subject blur](./assets/case2-person-hand-object/05-subject-blur.png) | ![depth blur](./assets/case2-person-hand-object/06-depth-blur.png) |

자동 초점: 0.713 (인물) · 대역 0.35 · 최대 CoC 19 px · 36 taps.

---

## 3. 전경 사물이 있는 인물 사진 (`case3-portrait-foreground`)

얼굴 앞에 큰 잎이 있다. 마테는 잎 일부를 피사체로 삼키고, Subject 블러는 그 잎을 선명하게 남긴다(마테 기반의 구조적 오류). Depth 엔진은 잎이 초점 대역보다 훨씬 앞(상대 심도 0.1 vs 초점 0.82)이므로 마테가 덮었더라도 보호하지 않고 흐림 쪽으로 보낸다.

[![sheet](./assets/case3-portrait-foreground/sheet.png)](./assets/case3-portrait-foreground/sheet.png)

| Original | Subject Matte | Depth Map |
| --- | --- | --- |
| ![original](./assets/case3-portrait-foreground/01-original.png) | ![matte](./assets/case3-portrait-foreground/02-subject-matte.png) | ![depth](./assets/case3-portrait-foreground/03-depth-map.png) |

| CoC Map | Subject blur (기존) | Depth blur (신규) |
| --- | --- | --- |
| ![coc](./assets/case3-portrait-foreground/04-coc.png) | ![subject blur](./assets/case3-portrait-foreground/05-subject-blur.png) | ![depth blur](./assets/case3-portrait-foreground/06-depth-blur.png) |

자동 초점: 0.818 (얼굴) · 대역 0.17 · 최대 CoC 19 px · 36 taps.

한계: 이 사진은 배경이 이미 아웃포커싱이고, DA V2 Small이 인물(0.82)과 배경(0.90)의 심도 차를 좁게 준다. 그래서 배경의 추가 흐림은 완만하다. 잎은 평평한 단색이라 흐려져도 육안 차이가 작다. 모델을 바꾸지 않는 한 이 사진에서 얻을 수 있는 최대치다.

---

## 4. 여러 거리에 사물이 있는 일반 사진 (`case4-multi-distance`)

피사체가 하나가 아닌 거리 풍경. u2netp 마테는 사실상 아무것도 잡지 못해(피복 3.4 %) Subject 블러는 사람·건물·노면을 한꺼번에 뭉갠다. Depth 블러는 전경 인파를 강하게 흐리고 트램·건물을 남겨 거리 순서가 보인다.

[![sheet](./assets/case4-multi-distance/sheet.png)](./assets/case4-multi-distance/sheet.png)

| Original | Subject Matte | Depth Map |
| --- | --- | --- |
| ![original](./assets/case4-multi-distance/01-original.png) | ![matte](./assets/case4-multi-distance/02-subject-matte.png) | ![depth](./assets/case4-multi-distance/03-depth-map.png) |

| CoC Map | Subject blur (기존) | Depth blur (신규) |
| --- | --- | --- |
| ![coc](./assets/case4-multi-distance/04-coc.png) | ![subject blur](./assets/case4-multi-distance/05-subject-blur.png) | ![depth blur](./assets/case4-multi-distance/06-depth-blur.png) |

자동 초점: 0.826 · 대역 0.10 · 최대 CoC 19 px · 36 taps.

---

## 5. 요약

| 케이스 | Subject 블러 | Depth 블러 |
| --- | --- | --- |
| 1. 인물+의자 | 인물만 선명, 벤치는 배경처럼 흐림 | 같은 초점면의 벤치 보존 |
| 2. 인물+손 사물 | 컵 손잡이 일부 손실, 인물 경계에 판(plate) 뭉갬 | 컵을 인물과 같은 면으로 유지, 경계 깨끗 |
| 3. 전경 사물 | 전경 잎을 선명하게 남김(오류) | 잎을 흐림 쪽으로 분리 |
| 4. 다중 거리 | 피사체 없음 → 화면 전체 뭉갬 | 거리별로 다른 흐림(인파·트램·건물) |

### 남은 과제

1. **깊이맵 경계와 마테 윤곽의 1–3 px 불일치** — 이번 구현은 (a) 실루엣 픽셀은 항상 CoC 보호, (b) 셰이더 alpha-guard로 경계를 넘는 탭 거부, (c) 경계 CoC 완화로 처리했다. 잔여 흐림은 10 % 수준이며 자동 테스트로 고정했다.
2. **상대 심도 압축** — 사례 3처럼 인물/배경 간격이 좁은 사진은 배경 흐림이 약하다. 초점 대역을 더 좁히면 인물 일부가 흐려지므로, 모델 교체(Base는 비상업 라이선스)나 깊이 상향 샘플링이 필요하다.
3. **수동 초점** — UI의 `Focus point`/`Focus range`로 사용자가 뒤쪽/앞쪽을 직접 고를 수 있다.

---

## 부록 — 사진 출처

| 케이스 | 파일 | 출처 / 라이선스 |
| --- | --- | --- |
| 1 | `assets/source/case1-person-chair.jpg` | 저장소 자체 샘플 `public/samples/film_test_portrait.jpg` (프로젝트 배포 자산) |
| 2 | `assets/source/case2-person-hand-object.jpg` | Pexels #3555596 (Pexels License, 상업적 사용 가능·저작자 표시 불요) |
| 3 | `assets/source/case3-portrait-foreground.jpg` | Pexels #16150144 (Pexels License) |
| 4 | `assets/source/case4-multi-distance.jpg` | Pexels #1670582 (Pexels License) |

원본은 1280 px long edge로 축소해 사용했다. 생성 스크립트는 `tools/qa/hf03-gallery.test.ts`, 케이스별 수치는 `assets/gallery-summary.json`.
