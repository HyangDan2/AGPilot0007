# WO-HF-01.1 — Subject Matting 품질 고도화 (PO 검수 갤러리)

- 브랜치: `feature/hf-01-matting-refinement` (base `feature/hf-01-matting` `4aea92c`, 기준 구현 `9151d7e`)
- 범위: HF-01.1-A(피사체 검출 정확도) · B(Alpha Matting 품질) · C(수동 교정 UX) · D(모델/후처리 한계 구분)
- 상태: Draft 제출 (main/beta 병합·배포 없음)
- 기존 증빙: [`docs/qa/hf01/README.md`](../hf01/README.md) — 14케이스 1차 제출

---

## 0. 먼저 읽을 것 — 검증 환경

이 저장소의 자동 분할은 **WebGPU + fp16 가중치**를 전제로 만들어져 있다. 이번 검수는 GPU가
`shader-f16`을 노출하지 않는 CI 호스트에서 수행했으므로, **동일한 핀 가중치(BiRefNet_lite 512,
SHA-256 `cdcc278a…`)** 를 **CPU 실행 프로바이더**로 돌려 알파를 만들었다. 앱 코드·가중치·전처리
(512 스쿼시, ImageNet 정규화, sigmoid)는 1차 제출과 같고, 실행 프로바이더만 다르다.

- 앱 코드 경로 자체(`cleanMatteAlpha` → `refineMatteAlpha`)는 **브라우저의 실제 앱 모듈을 그대로
  import**해 실행했다(아래 `docs/qa/hf01_1` 자산은 9151d7e의 업샘플 코드와 이번 코드의 출력).
- 수동 교정(§8)은 **실제 앱 UI**(Chromium, 1512×940)에서 실행한 화면이다. 교정 스트로크·합성·재보정은
  모델 추론이 필요 없어 이 호스트에서도 실동작한다.
- 실기기(휴대폰)·실 WebGPU 측정은 이번 라운드에서도 **미검증**이다.

재현 스크립트는 `.private/`가 아닌 작업 워크스페이스(`hf01-1-qa/`)에 두었고 저장소에는 넣지 않았다
(기밀 조사·평가 계획 아님, 단순 재현 도구). 필요하면 별도 전달한다.

---

## 1. 개선 요약

| 항목 | 1차(9151d7e) | 이번(HF-01.1) | 증빙 |
| --- | --- | --- | --- |
| A. 피사체 누락 (object-02) | 자동 알파 전체 0 (빈 결과) | **프레임 알파 0 → 피사체 크롭 재추론**으로 복구(피복 0 → 3.05%) | §5 |
| A. 배경 오검출/베일 | 배경 접지면에 저알파 잔상 유지 | 백드롭 색·구조 기반 **억제 전용** 클린업(`cleanMatteAlpha`) | §3, §4 |
| B. 경계 품질 | 512 알파를 3×3 조인트 바이리랄로 확대 | 동일 업샘플 + **512 그리드 클린업 선행** → 경계 전이 폭 20/20케이스에서 감소, soft edge 전 케이스 감소 | §3, §7 |
| C. 수동 교정 | Focus/Defocus/Eraser, 브러시 크기, 스트로크당 Undo | 그대로 + **패널 내 Undo/Redo 버튼**과 `Subject crop recovered` 표시 | §8 |
| D. 모델 vs 후처리 | 미구분 | **대체 업샘플(Guided filter)·색선 기반 알파·전역 바이리랄 샤프닝을 실측 비교 후 기각**, 원인을 모델 512 해상도 한계로 특정 | §9 |

핵심 원칙: **억제 전용(suppress-only)**. 클린업은 어떤 픽셀에서도 알파를 *올리지 않는다*. 그래서
정상 케이스의 피복은 변하지 않고(최대 -0.25%p), 사용자가 브러시로 더한 영역을 깎아먹지 않는다.

---

## 2. 코드 변경

| 파일 | 내용 |
| --- | --- |
| `src/engine/optical/matteCleanup.ts` (신규) | 512 그리드 클린업: 백드롭 정규화 컨볼루션(반경 24), 색 거리·구조(그라디언트)·불확실성 3중 게이트, 소프트 플로어(0.04→0.16) |
| `src/engine/optical/matte.worker.ts` | 추론 후 클린업 적용, **결과가 비었으면 피사체 크롭 재추론**(중앙 0.60 → 모서리 4장, 최대 5회) 및 프레임 그리드 max 병합, `retry`·`clean` 진행 단계 추가 |
| `src/engine/optical/subjectMatte.ts` | `matteCoverage`, `isDegenerateMatte`, `MATTE_RETRY_CROPS` 추가 |
| `src/engine/optical/matteProtocol.ts` / `matteClient.ts` | `retryCrops` 결과 필드, 진행 단계 `retry`/`clean` |
| `src/components/optical/LensBlurPanel.tsx` | Matte 섹션 **Undo/Redo 버튼**, 추론 시간 표기에 `crop retry ×N`, 복구 안내 문구 |
| `tests/matte-cleanup.test.ts`, `tests/subject-matte.test.ts` | 클린업 5건 + 재시도 계획 3건 신규 |

업샘플(`matteRefine.ts`)은 **변경하지 않았다** — §9의 비교 결과가 바꾸지 않는 근거다.

---

## 3. 지표 (14 기존 + 6 신규 = 20케이스)

`soft edge` = 알파 17–238 구간 비율(앱의 `softEdgeRatio`와 같은 정의), `경계 전이` = 알파 0.4–0.6
픽셀에서 `0.8 / |∇α|`의 중앙값(작업 해상도 px), `피복` = 알파 > 127 비율.

| 케이스 | 작업 해상도 | soft edge 전 | soft edge 후 | 경계 전이 전(px) | 전이 후(px) | 피복 전 | 피복 후 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `person-hair-01` | 1024×1280 | 6.14% | 5.58% | 7.96 | 7.93 | 65.51% | 65.50% |
| `person-hair-02` | 1024×1280 | 6.59% | 6.22% | 13.15 | 13.13 | 63.04% | 63.02% |
| `person-hair-03` | 1024×1280 | 2.46% | 2.16% | 8.54 | 8.54 | 41.78% | 41.78% |
| `person-hair-04` | 1024×1280 | 1.72% | 1.55% | 6.74 | 6.39 | 50.53% | 50.52% |
| `fur-animal-01` | 1024×1024 | 2.93% | 2.70% | 6.42 | 6.32 | 62.61% | 62.60% |
| `fur-animal-02` | 1024×1024 | 2.38% | 2.19% | 5.53 | 5.43 | 47.33% | 47.32% |
| `fur-animal-03` | 1024×1024 | 3.35% | 3.07% | 7.10 | 6.95 | 64.69% | 64.68% |
| `fur-animal-04` | 1024×1024 | 1.68% | 1.54% | 4.16 | 4.04 | 34.49% | 34.49% |
| `object-01` | 1024×768 | 4.41% | 4.10% | 3.15 | 3.07 | 15.96% | 15.94% |
| `object-02` (복구 알파 기준) | 1024×768 | 7.90% | 7.22% | 7.75 | 7.70 | 3.05% | 3.04% |
| `object-03` | 1024×768 | 4.56% | 4.14% | 5.04 | 4.92 | 9.52% | 9.49% |
| `object-04` | 1024×768 | 2.04% | 1.93% | 4.36 | 4.29 | 10.48% | 10.48% |
| `real-hair-01` | 2048×1441 | 1.64% | 1.32% | 8.87 | **6.54** | 36.30% | 36.05% |
| `real-fur-01` | 2048×1365 | 3.57% | 3.23% | 9.00 | 8.96 | 56.66% | 56.65% |
| `new-person-01` | 1638×2048 | 5.08% | 4.72% | 12.02 | 11.94 | 76.34% | 76.33% |
| `new-person-02` | 1920×1199 | 7.38% | 6.68% | 15.32 | 14.34 | 52.51% | 52.45% |
| `new-fur-01` | 1920×1440 | 1.74% | 1.61% | 4.38 | 4.29 | 47.89% | 47.85% |
| `new-fur-02` | 1920×1280 | 1.16% | 1.07% | 5.82 | 5.71 | 44.56% | 44.55% |
| `new-object-01` | 1920×1280 | 0.00% | 0.00% | – | – | 0.00% | 0.00% |
| `new-object-02` | 1242×839 | 1.69% | 1.57% | 2.36 | 2.30 | 5.95% | 5.94% |

- **정상 사례 품질 저하 없음**: 20케이스 전부 soft edge·경계 전이가 같거나 감소(악화 0건), 피복 변화 ≤ 0.25%p.
- `object-02` 행은 실패 상태가 아니라 §5의 **복구된 베이스 알파**에 클린업·업샘플을 적용한 값이다
  (실패 상태 자체는 알파 0이라 지표가 정의되지 않는다).
- `new-object-01`은 신규 사진에서 **같은 실패 모드가 재현**된 케이스다(§5 끝).

---

## 4. `hair-02` / `hair-03` 경계 확대 비교 (400%, 1:1 크롭 → 2× 표시)

`person-hair-02` — 아프로 뒤 회색 베일

| 1차(9151d7e) | HF-01.1 |
| --- | --- |
| [![hair-02 before](img/person-hair-02-edge-before.jpg)](img/person-hair-02-edge-before.jpg) | [![hair-02 after](img/person-hair-02-edge-after.jpg)](img/person-hair-02-edge-after.jpg) |

`person-hair-03` — 흰 배경 베일

| 1차(9151d7e) | HF-01.1 |
| --- | --- |
| [![hair-03 before](img/person-hair-03-edge-before.jpg)](img/person-hair-03-edge-before.jpg) | [![hair-03 after](img/person-hair-03-edge-after.jpg)](img/person-hair-03-edge-after.jpg) |

흰 배경 / 검은 배경 합성 (전체 900px)

| 케이스 | 1차 흰 배경 | HF-01.1 흰 배경 | HF-01.1 검은 배경 |
| --- | --- | --- | --- |
| `person-hair-02` | [전](img/person-hair-02-before-white.jpg) | [후](img/person-hair-02-after-white.jpg) | [후](img/person-hair-02-after-black.jpg) |
| `person-hair-03` | [전](img/person-hair-03-before-white.jpg) | [후](img/person-hair-03-after-white.jpg) | [후](img/person-hair-03-after-black.jpg) |
| `real-hair-01` | [전](img/real-hair-01-before-white.jpg) | [후](img/real-hair-01-after-white.jpg) | [후](img/real-hair-01-after-black.jpg) |

**정직한 한계**: `hair-02`는 경계 전이 폭이 13.15 → 13.13px로 사실상 그대로다. 이 사진은 회색
백드롭과 흑발의 명도 대비가 작아 **512 모델 알파 자체가 이미 넓은 불확실 구간을 갖는다**(§9 실험).
후처리로 더 좁히려면 모델 해상도(또는 다중 스케일 추론)가 필요하고, 그건 이번 라운드에서 성능
예산(클릭→알파 ≤3.5s)과 충돌해 넣지 않았다. 대신 **베일·플로어 억제로 soft edge를 6.59% → 6.22%**로
줄였고, 남은 잔상은 수동 교정(§8)으로 마무리하는 경로가 실제 사용 경로다.

---

## 5. `object-02` — 자동 분할 실패 → 크롭 재추론 복구

원인 규명(재현 3회, 동일 가중치):

| 입력 | 자동 알파 피복 |
| --- | --- |
| 전체 프레임 512 스쿼시(1차 경로) | **0.00%** (전부 0) |
| 512 레터박스(비율 유지 + 검은 패딩) | 0.00% |
| 중앙 0.80 크롭 | 0.00% |
| 중앙 0.70 크롭 | 0.02% |
| **중앙 0.60 크롭** | **8.49%** (프레임 환산 3.06%) |
| 중앙 0.50 크롭 | 0.11% |
| 중앙 0.40 크롭 | 0.00% |
| 대비 스트레치 1.25× | 0.00% |
| 수평 반전 | 0.00% |

즉 실패는 **피사체가 없는 것이 아니라, 얇은 잎이 512 격자에서 살리언시를 잃는 스케일 문제**다.
비율 유지·대비 보정·반전은 전부 무효였고, **화면을 좁혀 같은 피사체를 크게 보여줄 때만** 살아난다.
그래서 워커에 "결과가 비면 크롭으로 재추론" 경로를 넣었다(중앙 0.60 → 필요 시 모서리 4장, max 병합).

| 1차 (자동 알파 = 빈 결과) | HF-01.1 (크롭 복구 + 클린업/업샘플) |
| --- | --- |
| [![object-02 before](img/object-02-before-white.jpg)](img/object-02-before-white.jpg) | [![object-02 after](img/object-02-after-white.jpg)](img/object-02-after-white.jpg) |

검은 배경 합성: [복구 알파 기준](img/object-02-after-black.jpg)

- 복구 결과는 **잎과 줄기 상당부를 잡지만 화분과 일부 가지는 놓친다**. 1차 제출의 "수동 11획 페인트
  폴백"보다 출발점이 좋아졌지만, **완전 자동 성공으로 판정하지 않는다**(판정: 부분 복구).
- 실패가 남으면 UI는 이전과 동일하게 실패 상태를 보이고 수동 페인트를 안내한다(회귀 없음).

⚠️ **신규 사진 `new-object-01`(실내 화분, CC0)에서 같은 실패가 재현됐다.** 중앙 0.60 크롭에서도
피복 0이었다. 즉 이 실패 모드는 특정 사진이 아니라 **가는 잎/얇은 구조 + 밝은 배경** 조합의 모델
한계이며, 크롭 재추론은 그중 일부만 구제한다. 후속 대응 후보는 §9에 적었다.

---

## 6. 신규 실사 사진 6장 (CC0, Wikimedia Commons)

| 이름 | 내용 | 원본 | 라이선스 |
| --- | --- | --- | --- |
| `new-person-01` | 긴 머리·수염 남성 인물 | 4000×5000 | CC0 (subhamshome28, Pixabay 경유) |
| `new-person-02` | 흑발 인물 | 5340×3336 | CC0 (himanshugunarathna) |
| `new-fur-01` | 갈색 털 고양이(햇빛) | 4032×3024 | CC0 (Mattkiska) |
| `new-fur-02` | 래브라도 리트리버 | 6240×4160 | CC0 (Dktue) |
| `new-object-01` | 실내 화분(가는 잎) | 5184×3456 | CC0 (Unsplash 경유) |
| `new-object-02` | 흰 배경 자전거 | 1242×839 | CC0 (Fasalul Abid Shj) |

| 케이스 | 1차 흰 배경 | HF-01.1 흰 배경 | HF-01.1 검은 배경 |
| --- | --- | --- | --- |
| `new-person-01` | [전](img/new-person-01-before-white.jpg) | [후](img/new-person-01-after-white.jpg) | [후](img/new-person-01-after-black.jpg) |
| `new-person-02` | [전](img/new-person-02-before-white.jpg) | [후](img/new-person-02-after-white.jpg) | [후](img/new-person-02-after-black.jpg) |
| `new-fur-01` | [전](img/new-fur-01-before-white.jpg) | [후](img/new-fur-01-after-white.jpg) | [후](img/new-fur-01-after-black.jpg) |
| `new-fur-02` | [전](img/new-fur-02-before-white.jpg) | [후](img/new-fur-02-after-white.jpg) | [후](img/new-fur-02-after-black.jpg) |
| `new-object-01` | [전](img/new-object-01-before-white.jpg) | [후](img/new-object-01-after-white.jpg) | [후](img/new-object-01-after-black.jpg) |
| `new-object-02` | [전](img/new-object-02-before-white.jpg) | [후](img/new-object-02-after-white.jpg) | [후](img/new-object-02-after-black.jpg) |

각 사진의 원본 파일명·출처 URL·저작자는 `.private/`가 아닌 로컬 도구 출력으로만 보관했고,
위 표의 라이선스는 Commons 파일 카드에서 확인한 값이다. 원본 파일은 저장소에 넣지 않았다
(용량·재배포 최소화). 필요하면 요청 시 전달한다.

---

## 7. 나머지 14케이스 무회귀 (흰 배경 / 검은 배경 / 경계 확대)

`docs/qa/hf01/README.md`의 14케이스 전부를 같은 방식으로 다시 렌더링했다. 표(§3)대로 soft edge와
경계 전이가 **모두 같거나 감소**했다.

| 케이스 | 흰 배경 전 | 흰 배경 후 | 검은 배경 후 | 경계 전 | 경계 후 |
| --- | --- | --- | --- | --- | --- |
| `person-hair-01` | [전](img/person-hair-01-before-white.jpg) | [후](img/person-hair-01-after-white.jpg) | [후](img/person-hair-01-after-black.jpg) | [전](img/person-hair-01-edge-before.jpg) | [후](img/person-hair-01-edge-after.jpg) |
| `person-hair-04` | [전](img/person-hair-04-before-white.jpg) | [후](img/person-hair-04-after-white.jpg) | [후](img/person-hair-04-after-black.jpg) | [전](img/person-hair-04-edge-before.jpg) | [후](img/person-hair-04-edge-after.jpg) |
| `fur-animal-01` | [전](img/fur-animal-01-before-white.jpg) | [후](img/fur-animal-01-after-white.jpg) | [후](img/fur-animal-01-after-black.jpg) | [전](img/fur-animal-01-edge-before.jpg) | [후](img/fur-animal-01-edge-after.jpg) |
| `fur-animal-02` | [전](img/fur-animal-02-before-white.jpg) | [후](img/fur-animal-02-after-white.jpg) | [후](img/fur-animal-02-after-black.jpg) | [전](img/fur-animal-02-edge-before.jpg) | [후](img/fur-animal-02-edge-after.jpg) |
| `fur-animal-03` | [전](img/fur-animal-03-before-white.jpg) | [후](img/fur-animal-03-after-white.jpg) | [후](img/fur-animal-03-after-black.jpg) | [전](img/fur-animal-03-edge-before.jpg) | [후](img/fur-animal-03-edge-after.jpg) |
| `fur-animal-04` | [전](img/fur-animal-04-before-white.jpg) | [후](img/fur-animal-04-after-white.jpg) | [후](img/fur-animal-04-after-black.jpg) | [전](img/fur-animal-04-edge-before.jpg) | [후](img/fur-animal-04-edge-after.jpg) |
| `object-01` | [전](img/object-01-before-white.jpg) | [후](img/object-01-after-white.jpg) | [후](img/object-01-after-black.jpg) | [전](img/object-01-edge-before.jpg) | [후](img/object-01-edge-after.jpg) |
| `object-03` | [전](img/object-03-before-white.jpg) | [후](img/object-03-after-white.jpg) | [후](img/object-03-after-black.jpg) | [전](img/object-03-edge-before.jpg) | [후](img/object-03-edge-after.jpg) |
| `object-04` | [전](img/object-04-before-white.jpg) | [후](img/object-04-after-white.jpg) | [후](img/object-04-after-black.jpg) | [전](img/object-04-edge-before.jpg) | [후](img/object-04-edge-after.jpg) |
| `real-fur-01` | [전](img/real-fur-01-before-white.jpg) | [후](img/real-fur-01-after-white.jpg) | [후](img/real-fur-01-after-black.jpg) | [전](img/real-fur-01-edge-before.jpg) | [후](img/real-fur-01-edge-after.jpg) |

신규 6장의 경계 확대(400%)와 2048px 실사 케이스

| 케이스 | 경계 전 | 경계 후 | 비고 |
| --- | --- | --- | --- |
| `new-person-01` | [전](img/new-person-01-edge-before.jpg) | [후](img/new-person-01-edge-after.jpg) | 전이 12.02 → 11.94px |
| `new-person-02` | [전](img/new-person-02-edge-before.jpg) | [후](img/new-person-02-edge-after.jpg) | 전이 15.32 → 14.34px |
| `new-fur-01` | [전](img/new-fur-01-edge-before.jpg) | [후](img/new-fur-01-edge-after.jpg) | 전이 4.38 → 4.29px |
| `new-fur-02` | [전](img/new-fur-02-edge-before.jpg) | [후](img/new-fur-02-edge-after.jpg) | 전이 5.82 → 5.71px |
| `new-object-02` | [전](img/new-object-02-edge-before.jpg) | [후](img/new-object-02-edge-after.jpg) | 전이 2.36 → 2.30px |
| `real-hair-01` (2048×1441) | [전](img/real-hair-01-edge-before.jpg) | [후](img/real-hair-01-edge-after.jpg) | 전이 8.87 → **6.54px** |
| `object-02` (복구 알파) | [전](img/object-02-edge-before.jpg) | [후](img/object-02-edge-after.jpg) | 복구 후 기준 |

---

## 8. 수동 교정 — 실제 앱 UI 증빙

브러시(추가/제외), 크기 조절, 스트로크당 Undo/Redo, 즉시 미리보기는 1차에서 동작했다. 이번에는
**패널 안에 Undo/Redo를 노출**해 자동 결과 바로 옆에서 되돌릴 수 있게 했다(스트로크 1획 = Undo 1단계).

| `object-02` MatteInspector 400% (복구 알파) | Focus 1획 교정 후 (패널) | Undo 1회 후 |
| --- | --- | --- |
| [![object-02 inspector](img/object-02-inspector-400.jpg)](img/object-02-inspector-400.jpg) | [![object-02 brush](img/object-02-brush-1stroke.jpg)](img/object-02-brush-1stroke.jpg) | [![object-02 undo](img/object-02-brush-undo.jpg)](img/object-02-brush-undo.jpg) |

| 앱 전체 화면 (object-02) |
| --- |
| [![object-02 app](img/object-02-app.jpg)](img/object-02-app.jpg) |

- 캡처 조건: Chromium 1512×940, 실제 `Film Studio` 앱, `Lens Blur → Subject matte`.
- 1획 후 패널 캡션 `1 refinement stroke`, Undo 활성/Redo 비활성, Undo 1회로 스트로크 제거까지 화면으로 확인.
- 이 호스트에서는 자동 분할 버튼이 `Auto subject needs WebGPU here`로 막혀(§0) 알파를 주입했고,
  스트로크 합성·재보정·Undo/Redo는 **앱의 실제 워커 경로**로 실행됐다.

`person-hair-02` MatteInspector 뷰 (400% cutout / alpha)

| 400% cutout | alpha |
| --- | --- |
| [![hair-02 inspector](img/person-hair-02-inspector-400.jpg)](img/person-hair-02-inspector-400.jpg) | [![hair-02 alpha](img/person-hair-02-inspector-alpha.jpg)](img/person-hair-02-inspector-alpha.jpg) |

`person-hair-02` Focus 1획 교정 후 패널: [캡처](img/person-hair-02-brush-1stroke.jpg)

---

## 9. D — 모델 한계 vs 후처리 한계 (실측 비교, 기각 기록)

후처리 후보를 실제로 구현해 같은 512 알파에 적용하고, §3과 같은 지표로 비교했다.

| 후보 | 결과 | 판정 |
| --- | --- | --- |
| **Guided filter 업샘플**(He 2010, 반경 1–2, 계수 평활 0–2) | `hair-02/03` 경계 전이 -8~-16% (개선) 이지만 `object-01` +45%, `real-hair-01` +42%, 털 4건 +8~+25% **악화** | **기각** (회귀) |
| **색선(color-line) 기반 알파 재추정**(윈도 FG/BG 평균) | 배경/머리 색이 섞인 구간에서 신뢰도가 서지 않아 변화 미미, 잔상 유지 | **기각** |
| **전역 바이리랄 샤프닝**(밴드 한정, r=2) | 모든 케이스에서 전이 폭 +4~+8% (더 번짐) | **기각** |
| **베일 소프트 플로어 + 백드롭 억제(채택)** | 전 케이스 soft edge 감소, 전이 폭 감소 또는 동일, 피복 손실 ≤0.25%p | **채택** |
| **피사체 크롭 재추론** | `object-02` 0 → 3.05% 복구 | **채택** |

정리하면:

- **모델 한계** — 512 스쿼시 알파의 공간 해상도. `hair-02`의 13px 전이, 얇은 잎(`object-02`,
  `new-object-01`) 실패, 완전 자동 성공률은 여기서 결정된다. 업샘플 알고리즘을 어떻게 바꿔도
  512 격자에 없는 정보는 복원되지 않는다(위 표의 악화가 그 증거).
- **후처리 한계** — 512 알파의 저알파 잔상(베일)과 배경색 잔재는 클린업으로 줄일 수 있고, 줄였다.
  다만 억제 강도를 올리면 실제 머리카락 가는 결도 함께 깎이므로 소프트 플로어(0.04→0.16)가
  실용 상한이다.

**모델 교체는 하지 않았다.** 후보(RMBG-2.0 등)는 라이선스(비상업) 또는 512 → 고해상도 재설계가
필요해 "유의미한 개선 없이 교체 금지" 조건에 걸린다. 다중 스케일(피사체 크롭 2차 추론)이 다음
후보이며, 성능 예산(추론 2회 = +2.5s) 승인이 필요하다.

---

## 10. 남은 한계 / 후속

1. 실 WebGPU(실기기) 측정 — 이번 라운드도 CI 호스트 CPU 실행이다. 클릭→알파 시간은 1차 제출
   수치(2.62s / 2.67s)를 그대로 인용하지 않는다.
2. `hair-02`·`new-person-02` 같은 저대비 경계 — 다중 스케일 추론(승인 필요) 또는 모델 교체로만 개선.
3. `object-02`·`new-object-01` 같은 얇은 잎 — 크롭 재추론이 일부만 구제. 타일 앙상블(최대 4타일)은
   추론 시간이 4배가 되어 이번에는 넣지 않았다.
4. 익스포트 경로의 알파는 여전히 프리뷰·인스펙터 기준이며, 원본 해상도 타일 보정은 별도 과제다.
5. PWA 오프라인 재사용·캐시 동작은 코드 변경이 없어 재측정하지 않았다(가중치·런타임 자산 불변).

---

## 11. 재현

```bash
# 단위 검사 (마테 관련)
npx vitest run tests/matte-cleanup.test.ts tests/matte-refine.test.ts \
  tests/subject-matte.test.ts tests/matte-client.test.ts

# 전체
npm test
npm run build
```

알파 생성·비교 렌더는 §0의 설명대로 저장소 밖 도구로 수행했다(동일 가중치 SHA-256 핀 사용).
