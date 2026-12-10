# WO-HF-06.1.1 광학 샘플링 계약 교정

기준선 `db6ee33804e05b6b37dcc69a263dcf553b0ca0f6`. 작업 브랜치 `fix/hf-06-1-1-optical-contract`. CP‑01 `421a27b532dc56027d27e0d8c8f6d56b62e801f4`.

## 구현

- `shaderManager.ts`에서 기존 필름 보정, LUT, 그레인 및 날짜 합성의 색 도메인을 유지한다. 렌즈 경로에는 보정된 sRGB를 한 번 디코딩하여 RGBA16F에 기록한다. Scene 및 Plate prefilter, Golden Angle gather, Subject 합성 이후 sRGB로 한 번 인코딩한다. 렌즈 OFF는 같은 필름 셰이더에서 캔버스로 바로 출력한다.
- `webglRenderer.ts`는 Subject의 Plate 결과와 선명한 Scene을 Matte로 합성한다. Depth는 CoC에 따라 Scene을 모으며, Plate가 공급되는 계약에서는 배경 쪽만 Plate를 사용한다. 기존 Depth/Matte tap guard를 유지한다. 기존 hybrid 제품 플래너의 Depth는 Plate OFF를 사용한다.
- `renderTarget.ts`는 매번 Level 0을 갱신하기 전에 mip 필터를 무효화하고, 현재 프레임의 피라미드 생성이 끝나면 공개한다. 짝수 축소에서 네이티브 생성을 확인한다. 홀수 축소 및 네이티브 오류는 `linearMipDownsample.ts`에서 별도 RGBA16F 타깃으로 필터링한 뒤 레벨별로 복사한다. 둘 다 실패하면 선형 Level 0으로 제한한다. RGBA16F 자체를 할당할 수 없으면 보정 프레임을 표시한다.
- Plate의 `(linear RGB × validity, validity)`를 필터링한 뒤 샘플링 시 한 번 정규화한다. 무효 샘플을 Level 0에서 다시 확인하고 여전히 무효이면 중심 색을 사용한다. Scene의 경우 전체 화면에서 prefilter를 우회하는 대신 `prefilterBoundary.ts`의 가이드 경계 거리로 각 tap의 LOD를 제한한다.
- Output Frame, 실제 캔버스 Gather, Depth Grid, Scene 및 절반 크기 Plate를 독립적으로 취급한다. 타일은 crop 크기에 맞춰 CoC를 정규화하고 Matte 좌표를 전체 프레임으로 투영한다. 타일과 전체 프레임의 mip 그리드 위상차는 검증 범위에 포함한다.

## 샘플링 스윕

G08은 256×192 제품 렌더러에서 고정 ROI `x=44, y=44, 168×104`의 인코딩 전 RGB를 측정했다. Grid, 합성 숲, 합성 사막, HF‑04 숲 대체 사진, HF‑04 사막 대체 사진을 Preview와 Export로 각각 렌더링했다. Baseline의 prefilter를 끄고 Candidate만 켰다. Preview 16 tap과 Export 54 tap을 각 쌍에서 공유했다. Reference는 같은 셰이더의 256 유효 tap과 prefilter OFF로 생성했다. 128→256 tap의 RMSE 차이는 0.00453–0.01924로 미해결 샘플링 오차가 남았다. 집계는 동일 픽셀 수의 각 RGB RMSE 제곱 평균의 제곱근이다. G06/G07 단일 광원에서는 면적 적분 조리개를 물리 기준으로 함께 측정했다.

| Footprint | Mip bias | 외곽 LOD 스케일 | 통합 RMSE | 개선율 | 최대 직경 오차 절댓값 |
| --- | --- | --- | --- | --- | --- |
| 0.25 | 0 | 1 | 0.018638 | 51.42% | 83.20% |
| 0.35 | 0 | 1 | 0.013280 | 65.39% | 72.29% |
| 0.40 | 0 | 1 | 0.011366 | 70.38% | 69.27% |
| 0.45 | 0 | 1 | 0.009760 | 74.56% | 67.01% |
| 0.50 | 0 | 1 | 0.008473 | 77.92% | 64.39% |
| 0.50 | −0.25 | 1 | 0.010651 | 72.24% | 68.28% |
| 0.50 | +0.25 | 1 | 0.006872 | 82.09% | 56.12% |
| 0.55 | 0 | 0.80 | 0.008507 | 77.83% | 75.16% |
| 0.60 | 0 | 0.70 | 0.008301 | 78.36% | 79.50% |
| 0.65 | 0 | 0.75 | 0.007366 | 80.80% | 76.89% |

기존 스케일 0.50과 bias 0을 잠정 유지한다. 양의 bias는 단일 픽셀 광원의 외곽 폭을 추가로 악화시켰다. 시도한 외곽 가중치 변형은 직경을 악화시켰다. 0.50에서 G08 기준선 0.038367은 0.008473으로 감소했고, 고정 평가군의 최저 개선율은 50.95%였다. 단일 픽셀 광원 G06/G07은 미달이다. 정량 자료에는 조리개 5/6/8/9 blade별 측정치와 14/26px CoC가 포함된다. 가장 큰 외곽 폭 오차 +1150%는 2px로 측정된 조리개 기준과 피크를 놓친 성긴 radial profile 사이의 오차를 포함한다. 동일 조건의 GPU 결과는 CP‑03 검증에서 추가한다.

## 검증 리비전

CP‑02는 `f0cbdb0418bd18cc45c8058aaa8ae296886b23b8`, 검증 대상 코드는 `219fc1bdbfc23a0672310667fff44d99c261f81c`다. CP‑03는 `b5386181493c9dbd69153ad01e74bfe6a4625ff4`다.

CP‑02 이후 제품의 Plate Equal-energy Fixture에서 초기 half-resolution seed가 흑백 줄무늬에 편향되어 165로 출력되는 것을 확인했다. 현재 Plate는 Scene 텍셀을 먼저 면적·유효도로 축소한 뒤 기존 배경 추정·전파를 수행한다. 경계가 모든 tap의 최대 지원 범위 밖에 있는 경우 Scene의 tap별 경계 텍스처 조회를 생략한다. 해당 변경 이후 제품 수치, 테스트, 빌드 및 통합을 재검증했다.

| Gate | 결과 | 최종 증거 |
| --- | --- | --- |
| G01 | PASS | Subject Plate 합성과 Depth Scene 및 명시적 Depth + Matte + Plate가 제품 렌더러에서 실행됐다. |
| G02 | PASS | Scene과 Plate의 네이티브·강제 커스텀 Equal-energy 모두 188. 홀수 커스텀은 187. 렌즈 텍스처는 RGBA16F를 사용한다. |
| G03 | PASS | 프레임/Recipe/ON·OFF/소스/Resize, 강제 Native 실패, 양쪽 실패 시 Level 0, WebGL Context Loss/Restore를 실행했다. |
| G04 | PASS | 6개 합성 경계의 고정 ROI에서 prefilter OFF 대비 신규 색 번짐 0픽셀. Depth의 기존 최대 혼색 11–42/255를 관찰했다. |
| G05 | PASS | 실제 크기와 반 크기 캡처 및 texel 단위 정합, 실제 Preview/Export 회귀를 확인했다. 정렬된 합성 타일의 내부 ROI 차이는 Grid 0, Subject Grid 최대 1/255였다. |
| G06 | FAIL | 단일 광원 직경 최대 오차 절댓값 64.39%, 허용 ±5%. |
| G07 | FAIL | 단일 광원 외곽 폭이 +10% 한도를 넘었다. 조리개별 profile, 유효 기준과 제한 사항은 ZIP에 기록했다. |
| G08 | PASS | 선형광 RGB RMSE 0.038367 → 0.008473, 77.92% 개선. |
| G09 | PASS | 선형광 평균 0.215820, 기대 0.215861, DC Gain 오차 −0.01862%. |
| G10 | FAIL | 최대 GPU 중앙값 증가율 +37.79%, 최악 P95 증가율 +27.55%. 한도 +15%. |
| G11 | PASS | Beta 통합 빌드, 단위 998 pass, 브라우저 8 pass, Matte 모델 선택/플로팅 패널 및 모의 SW 갱신 배너를 확인했다. |
| G12 | PASS | 작업 브랜치 Production 빌드, Beta 통합 Production 및 Beta 빌드가 성공했다. |
| G13 | PASS | Engineering 프리릴리스의 ZIP을 인증 없이 내려받아 크기, SHA-256, 원본과의 바이트 일치를 확인했다. |

### G08 고정 ROI 세부 결과

| Fixture | 품질 | Tap | OFF RMSE | ON RMSE | 개선율 |
| --- | --- | --- | --- | --- | --- |
| 반복 격자 | preview | 16 | 0.093951 | 0.008568 | 90.88% |
| 합성 숲 | preview | 16 | 0.020476 | 0.003315 | 83.81% |
| 합성 사막 | preview | 16 | 0.024257 | 0.000801 | 96.70% |
| 숲 대체 사진 | preview | 16 | 0.026850 | 0.011757 | 56.21% |
| 사막 대체 사진 | preview | 16 | 0.022275 | 0.010666 | 52.12% |
| 반복 격자 | export | 54 | 0.057436 | 0.017965 | 68.72% |
| 합성 숲 | export | 54 | 0.007886 | 0.003403 | 56.84% |
| 합성 사막 | export | 54 | 0.011241 | 0.001897 | 83.12% |
| 숲 대체 사진 | export | 54 | 0.010700 | 0.005187 | 51.53% |
| 사막 대체 사진 | export | 54 | 0.008184 | 0.004014 | 50.95% |

### GPU 비교

Chrome Headless 159와 Apple M1 ANGLE Metal을 첫 환경 구성에서 확인했다. 768×512 및 769×513 Preview, 동일 입력/레시피, 워밍업 6회, 프레임 query 24개 및 구간 query 8개를 사용했다. `EXT_disjoint_timer_query_webgl2`에서 disjoint/미완료 결과를 제외했다. 최종 측정 조건마다 전체 프레임 query 24개가 유효했다. 아래 수치는 기준선 → 수정판 GPU ms다. 커스텀의 짝수 크기는 같은 짝수 기준선과 비교한다.

| 모드 | 경로 | 중앙값 (ms) | P95 (ms) | 중앙값 변화 |
| --- | --- | --- | --- | --- |
| Depth without Matte | Native | 1.965 → 2.002 | 2.316 → 2.518 | +1.88% |
| Depth without Matte | 강제 Custom | 1.965 → 2.099 | 2.316 → 2.787 | +6.80% |
| Depth without Matte | 홀수 | 2.020 → 2.151 | 2.532 → 2.865 | +6.46% |
| Subject | Native | 1.883 → 1.363 | 2.578 → 1.980 | −27.60% |
| Subject | 강제 Custom | 1.883 → 1.418 | 2.578 → 2.026 | −24.68% |
| Subject | 홀수 | 1.862 → 1.526 | 2.660 → 2.179 | −18.02% |
| Depth + Matte | Native | 2.011 → 2.402 | 2.543 → 3.140 | +19.47% |
| Depth + Matte | 강제 Custom | 2.011 → 2.462 | 2.543 → 3.244 | +22.45% |
| Depth + Matte | 홀수 | 2.012 → 2.457 | 2.519 → 2.606 | +22.12% |
| Depth + Matte + Plate | Native | 2.438 → 2.547 | 3.022 → 3.172 | +4.45% |
| Depth + Matte + Plate | 강제 Custom | 2.438 → 3.005 | 3.022 → 3.628 | +23.26% |
| Depth + Matte + Plate | 홀수 | 2.207 → 3.041 | 3.048 → 3.810 | +37.79% |

렌즈 색상 타깃과 scratch의 추산량은 최종 조건에서 약 4.0–6.5 MiB다. Matte/Depth 등의 업로드 텍스처와 드라이버 할당 오버헤드는 이 범위에서 제외했다. 구간 계측은 별도 프레임에서 수행했다. Scene, Plate, Native/Custom mip, Gather의 구간별 표본과 반복 프레임은 ZIP에 포함된다.

### Beta 통합과 회귀

공통 조상은 `5a3dc21`이다. 원격 Beta `a9fac9e924dbcda55140091aba69584978478b8e`에서 분리한 Worktree에 `219fc1b`를 `git merge --no-commit --no-ff`로 적용했다. 병합 충돌은 없었다. Matte 모델 선택과 플로팅 오버레이, 합성 갱신 이벤트의 PWA 배너, 기존 Local Mask, Guided Upright, 레시피 저장, Export Readiness 검사를 확인했다. 실제 서비스 워커 교체는 모의 이벤트 증거와 구분한다. 현재 main의 브랜딩 변경 `3b3c43a`의 캐논 글꼴 스택은 향후 릴리스 통합 시 보존해야 한다.

- 기준선 `npm ci`, `npm test` 993 pass/21 skip, `npm run build` 성공.
- 수정 코드 `HF03_OUT=.private/hf-06-1-1/final-hf03 npm test` 994 pass/21 skip. `npm run build` 성공. 변경 범위 Chromium E2E 6 pass.
- Beta dry-run `HF03_OUT=.private/hf-06-1-1/hf03 npm test -- --maxWorkers=4` 998 pass/21 skip. `npm run build`, `npm run build:beta` 성공. Chromium E2E 8 pass/2 skip.
- 초기 Beta 단위 검사에는 병행 실행 중 시간 제한 6건이 있었다. 최대 워커 수를 4로 제한한 전체 재실행은 통과했다. 처음 Beta E2E는 앱의 beta base와 테스트가 찾는 루트가 달라 기본 base에서 재실행했다. Beta 고유 UI는 실제 beta base에서 별도 확인했다.
- 기준선에서 가이드 없는 렌즈 ON이 Export에 차이를 낸다는 예전 E2E 기대값이 실패했다. 가이드가 없으면 제품 플래너가 null을 반환하는 계약에 맞춰 수정했다.

### 재현 명령

`npm ci` 후 작업 코드에서 `npm run dev -- --host 127.0.0.1 --port 5191 --strictPort`를 시작한다. 기준선/역사 비교는 별도 worktree에 `tools/hf0611/product.{ts,html}`만 복사하고 5192 포트에서 띄운다. 측정 도구 인자와 브라우저 모드는 다음과 같다.

```sh
export HF0611_CODE_SHA=219fc1bdbfc23a0672310667fff44d99c261f81c
node --experimental-strip-types tools/hf0611/sweep.ts
node --experimental-strip-types tools/hf0611/boundary.ts
node --experimental-strip-types tools/hf0611/gallery.ts
HF0611_BASE_URL=http://127.0.0.1:5192 \
  HF0611_BASE_SHA=db6ee33804e05b6b37dcc69a263dcf553b0ca0f6 \
  node --experimental-strip-types tools/hf0611/performance.ts
PW_PROJECT=chromium npx playwright test tests/e2e/hf0611-product.spec.ts \
  tests/e2e/lens-blur-glsl.spec.ts tests/e2e/lens-blur-render.spec.ts
```

HF‑05 및 HF‑06.1의 (동일 입력) 이력 캡처를 만들려면 5192 포트의 기준 작업 트리를 각각 `5a3dc21`, `db6ee33`로 준비한다. `HF0611_GALLERY_TAG=hf05` 또는 `hf061`, 해당 `HF0611_CODE_SHA`, `HF0611_URL=http://127.0.0.1:5192`를 지정하여 `gallery.ts`를 실행한다. `node_modules/.bin/vite-node tools/hf0611/assemble.ts`로 대표 PNG를 조합한다.

### 갤러리와 별도 납품

대표 비교, PSF 분포, Impulse, 경계, 네이티브/커스텀 및 선형광 ROI는 [경량 갤러리](optical-contract-gallery/README.md)에서 확인할 수 있다.

- 원본 크기 ZIP `AGPilot0007_WO-HF-06.1.1_Optical-Gallery_219fc1b.zip` (37,295,005 bytes, 297 항목).
- SHA-256 `a8810b5cbb5ae24a509d0b234a204fa5ed77aae2ef8eb665bb24e8fd5408d001`. PNG 디코딩 확인, ZIP CRC 검사 및 파일별 체크섬을 제공한다.
- ZIP은 검증 코드 `219fc1bdbfc23a0672310667fff44d99c261f81c`를 가리킨다. 원본 크기 Original/Before/After, 제품 캔버스 스크린샷, Preview/Export 및 타일 차이 PNG, G08 ROI의 Float32 샘플, GPU/경계/스윕 및 QA 원본을 포함한다.

- 인증 없이 공개 다운로드 URL을 열어 ZIP을 내려받았다. 다운로드한 파일은 로컬 원본 및 GitHub가 기록한 SHA-256과 일치했다. ZIP 안의 QA 문서는 게시 전 검증 기록이며 현재 G13 판정은 이 보고서에 있다. [ZIP 다운로드](https://github.com/HyangDan2/AGPilot0007/releases/download/engineering-wo-hf-06.1.1/AGPilot0007_WO-HF-06.1.1_Optical-Gallery_219fc1b.zip) · [Engineering 프리릴리스](https://github.com/HyangDan2/AGPilot0007/releases/tag/engineering-wo-hf-06.1.1)

### 남은 확인

원래 HF‑06.1 PO 사진의 UAT는 UNVERIFIED이다. 저장소에 있던 HF‑01.3 인물·머리카락 매트와 HF‑04 숲·사막 사진으로 대체 검증했다. 저장한 가이드로 렌더러를 검증했으며 모델 추론 품질은 별도다. 단일 픽셀 광원에서 드러난 표본 희소성과 일부 Depth 모드의 GPU 비용이 인수 조건을 막는다. 임의 위상의 초대형 타일, 실제 기기별 가이드 오차, 깊이 순서 및 가림 처리는 별개 검증 범위다. PO 인수 PENDING이고 실제 Beta/Main 병합과 Pages 배포는 이루어지지 않았다.
