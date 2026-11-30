# WO-02 — 깊이 인식 블러 품질 비교 갤러리 (4개 대표 케이스)

- 브랜치: `feature/hf-02-depth-aware-blur` (main·beta 미병합)
- 목적: 기존 **마테 기반 서브젝트 블러**와 새 **깊이 기반 블러**(프로토타입)를 같은 사진·같은 엔진 파라미터로 나란히 비교한다.
- 산출물은 **제품 엔진의 CPU 레퍼런스 경로**로 만들었다: `refineMatteAlpha` → `planLensBlur` → `buildBackgroundPlate` → `blurRgbaReference` (기존 경로), `subjectBlurMapping`/`apertureTapWeights`/`suggestTaps`/`focusFalloff` + `blurRgbaReference` (깊이 프로토타입). 목업이 아니다.
- 깊이 블러는 **갤러리 전용**이며 앱 UI·파이프라인에는 연결하지 않았다.
- 모델: Depth Anything V2 Small q4f16(392²) 기본 비교, MiDaS v2.1 small(256²)은 깊이맵 비교용.

공통 파라미터: f/1.8 · 7-blade · blur amount 1.0 · edge feather 0.45 · export 품질(64 taps) · 작업 해상도 640 px long edge · 초점면은 마테 내부 깊이의 중앙값.

| 열 | 의미 |
| --- | --- |
| 원본 | 640 px로 줄인 원본 |
| 서브젝트 마테 | 앱이 쓰는 u2netp 320 마테를 `refineMatteAlpha`로 업샘플한 결과 (흰색 = 피사체) |
| 깊이(DA V2 S) | Depth Anything V2 Small 392², 밝을수록 가까움 |
| 깊이(MiDaS) | MiDaS v2.1 small 256², 같은 규약 |
| CoC 맵 | 깊이에서 계산한 흐림 원 직경(흰색 = 최대 흐림) |
| 기존 서브젝트 블러 | 마테 × PSF (현재 제품 경로) |
| 깊이 블러(프로토타입) | 같은 gather를 깊이 필드로 구동 |

---

## 1. 인물 + 의자 (`case1-person-chair`)

벤치는 인물과 거의 같은 초점면에 있는데, 마테는 인물만 잡는다. 마테 기반 블러는 벤치를 배경으로 밀어 흐리게 만들고, 깊이 기반은 벤치를 초점면에 남긴다.

[![sheet](./assets/case1-person-chair/sheet.png)](./assets/case1-person-chair/sheet.png)

| 원본 | 서브젝트 마테 | 깊이 (DA V2 S) | 깊이 (MiDaS) |
| --- | --- | --- | --- |
| ![original](./assets/case1-person-chair/01-original.png) | ![matte](./assets/case1-person-chair/02-subject-matte.png) | ![depth- da](./assets/case1-person-chair/03-depth-dav2s.png) | ![depth-midas](./assets/case1-person-chair/04-depth-midas.png) |

| CoC 맵 | 기존 서브젝트 블러 | 깊이 블러 (프로토타입) |
| --- | --- | --- |
| ![coc](./assets/case1-person-chair/05-coc.png) | ![subject blur](./assets/case1-person-chair/06-subject-blur.png) | ![depth blur](./assets/case1-person-chair/07-depth-blur.png) |

관찰: MiDaS 깊이맵은 인물이 하나의 덩어리이고 벤치 난간이 사라진다. DA는 난간 격자와 팔걸이까지 분리되어, 깊이 블러에서 벤치가 살아남는다.

---

## 2. 인물 + 손에 든 사물 (`case2-person-hand-object`)

손에 든 유리컵은 인물과 같은 초점면이고, 테이블·휴대폰은 그보다 앞이다. 마테는 컵 손잡이 일부를 놓치고, 깊이는 컵을 인물과 같은 면으로 묶는다.

[![sheet](./assets/case2-person-hand-object/sheet.png)](./assets/case2-person-hand-object/sheet.png)

| 원본 | 서브젝트 마테 | 깊이 (DA V2 S) | 깊이 (MiDaS) |
| --- | --- | --- | --- |
| ![original](./assets/case2-person-hand-object/01-original.png) | ![matte](./assets/case2-person-hand-object/02-subject-matte.png) | ![depth-da](./assets/case2-person-hand-object/03-depth-dav2s.png) | ![depth-midas](./assets/case2-person-hand-object/04-depth-midas.png) |

| CoC 맵 | 기존 서브젝트 블러 | 깊이 블러 (프로토타입) |
| --- | --- | --- |
| ![coc](./assets/case2-person-hand-object/05-coc.png) | ![subject blur](./assets/case2-person-hand-object/06-subject-blur.png) | ![depth blur](./assets/case2-person-hand-object/07-depth-blur.png) |

---

## 3. 전경 사물이 있는 인물 사진 (`case3-portrait-foreground`)

얼굴 앞에 잎이 있다. 마테는 잎과 얼굴을 한 덩어리로 잡아 **가장 가까운 잎까지 선명하게** 남긴다(마테 기반 블러의 구조적 한계). 깊이는 잎을 별도 전경으로 분리해 초점면(얼굴) 밖으로 밀어낸다.

[![sheet](./assets/case3-portrait-foreground/sheet.png)](./assets/case3-portrait-foreground/sheet.png)

| 원본 | 서브젝트 마테 | 깊이 (DA V2 S) | 깊이 (MiDaS) |
| --- | --- | --- | --- |
| ![original](./assets/case3-portrait-foreground/01-original.png) | ![matte](./assets/case3-portrait-foreground/02-subject-matte.png) | ![depth-da](./assets/case3-portrait-foreground/03-depth-dav2s.png) | ![depth-midas](./assets/case3-portrait-foreground/04-depth-midas.png) |

| CoC 맵 | 기존 서브젝트 블러 | 깊이 블러 (프로토타입) |
| --- | --- | --- |
| ![coc](./assets/case3-portrait-foreground/05-coc.png) | ![subject blur](./assets/case3-portrait-foreground/06-subject-blur.png) | ![depth blur](./assets/case3-portrait-foreground/07-depth-blur.png) |

관찰: 케이스 3의 CoC 맵에서 잎이 흰색(흐림)으로 나오는지가 핵심이다. 마테 기반 결과는 잎이 검게(선명) 남아 "전경 사물"을 전혀 처리하지 못한다.

---

## 4. 여러 거리의 사물이 있는 일반 사진 (`case4-multi-distance`)

피사체가 하나가 아닌 장면. u2netp 마테는 사실상 아무것도 잡지 못해(피복 3.4 %) 마테 기반 블러는 사람·건물·노면을 한꺼번에 뭉갠다. 깊이 기반은 전경 인파만 강하게 흐리고 트램·건물은 상대적으로 남긴다.

[![sheet](./assets/case4-multi-distance/sheet.png)](./assets/case4-multi-distance/sheet.png)

| 원본 | 서브젝트 마테 | 깊이 (DA V2 S) | 깊이 (MiDaS) |
| --- | --- | --- | --- |
| ![original](./assets/case4-multi-distance/01-original.png) | ![matte](./assets/case4-multi-distance/02-subject-matte.png) | ![depth-da](./assets/case4-multi-distance/03-depth-dav2s.png) | ![depth-midas](./assets/case4-multi-distance/04-depth-midas.png) |

| CoC 맵 | 기존 서브젝트 블러 | 깊이 블러 (프로토타입) |
| --- | --- | --- |
| ![coc](./assets/case4-multi-distance/05-coc.png) | ![subject blur](./assets/case4-multi-distance/06-subject-blur.png) | ![depth blur](./assets/case4-multi-distance/07-depth-blur.png) |

---

## 5. 요약

| 케이스 | 마테 기반이 잘하는 것 | 깊이 기반이 더하는 것 |
| --- | --- | --- |
| 1. 인물+의자 | 머리카락 경계가 부드럽다 | 같은 초점면의 벤치를 보존 |
| 2. 인물+손 사물 | 컵 손잡이 일부를 놓침 | 컵을 인물과 같은 면으로 유지 |
| 3. 전경 사물 | **전경 잎을 선명하게 남김(오류)** | 잎을 흐림 쪽으로 분리 |
| 4. 다중 거리 | 피사체 없음 → 전체 블러 | 거리별로 다른 흐림 |

공통 약점(후속 과제): 깊이맵 경계가 인물 윤곽에서 1–3 px 어긋난다. 제품화 시 (a) 마테를 깊이 경계의 가이드로 쓰는 하이브리드, (b) 경계 근처 CoC 완화, (c) 가이드 업샘플(마테의 `refineMatteAlpha` 방식) 중 하나가 필요하다. 이는 WO-03 범위다.

---

## 부록 — 사진 출처

| 케이스 | 파일 | 출처 / 라이선스 |
| --- | --- | --- |
| 1 | `assets/source/case1-person-chair.jpg` | 저장소 자체 샘플 `public/samples/film_test_portrait.jpg` (프로젝트 배포 자산) |
| 2 | `assets/source/case2-person-hand-object.jpg` | Pexels #3555596 (Pexels License, 상업적 사용 가능·저작자 표시 불요) |
| 3 | `assets/source/case3-portrait-foreground.jpg` | Pexels #16150144 (Pexels License) |
| 4 | `assets/source/case4-multi-distance.jpg` | Pexels #1670582 (Pexels License) |

원본은 1280 px long edge로 축소해 사용했다. 생성 스크립트·파라미터는 `tools/qa/hf02-gallery.test.ts` 참고.
