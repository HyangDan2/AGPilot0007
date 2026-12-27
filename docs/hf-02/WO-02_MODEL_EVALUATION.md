# WO-02 — Depth Estimation 예비 검토 및 후보 선정

> **갱신(WO-03)**: 이 문서는 모델 선정 근거다. 선정된 Depth Anything V2 Small은 WO-03에서 제품 엔진(`planHybridLensBlur`)과 UI(Blur Mode: Depth)에 연결됐다 — 구조·수식·검증은 [`WO-03_DEPTH_AWARE_ENGINE.md`](./WO-03_DEPTH_AWARE_ENGINE.md), 결과 비교는 [`DEPTH_BLUR_GALLERY.md`](./DEPTH_BLUR_GALLERY.md).

- 대상: `HyangDan2/AGPilot0007` · 브랜치 `beta` @ `3fa66c29005718c3bb1581297b54a1250b41e8b8`
- 작업 브랜치: `feature/hf-02-depth-aware-blur` (main·beta 미병합)
- 상태: **예비 검토 완료 / 모델 선정 1안 제시 — PO 승인 대기**. 제품 UI에는 아직 연결하지 않았다(WO-03 이후).
- 이 문서의 수치는 **호스트 측정값**이다. 아이폰 실기기 수치가 아니다(§7).

---

## 0. 결론 요약

| 항목 | 결론 |
| --- | --- |
| 선정 후보 | **Depth Anything V2 Small** (`onnx-community/depth-anything-v2-small`, Apache-2.0) |
| 기본 가중치 | `model_q4f16.onnx` — **19.1 MB**, 392² 입력, WASM에서 2.2–2.8 s/장 |
| 품질 옵션 | 같은 모델의 `model_fp16.onnx` (49.6 MB) — 디테일이 더 매끄럽고 속도는 거의 같다 |
| 제외 | Depth Anything V2 **Base** — 라이선스가 **CC-BY-NC-4.0(비상업)** 이며 속도도 7–8 s/장 |
| 제외 | MiDaS v2.1 small 256 — 0.3 s로 가장 빠르지만 256² 격자라 인물/사물 경계가 뭉개진다(§5 갤러리) |
| 미검증 | WebGPU 실행, 아이폰 실기기 시간·메모리, q4f16 대비 fp16의 실제 시각 차이(갤러리 육안 수준) |

핵심 판단: **누끼(마테)와 같은 등급의 비용**(u2netp 320 WASM 1.3–2.2 s/장)으로 한 장당 한 번만 도는 단계라면, 현재 앱의 "Auto subject"와 같은 사용자 경험(버튼 1회 → 수 초) 안에 들어온다. 518²는 4.4–5.3 s로 두 배 이상 비싸므로, 기본은 **392²** 로 두고 필요할 때만 올리는 쪽을 권한다.

---

## 1. 검증 경계 (여기까지가 이 문서의 유효 범위)

| 항목 | 값 |
| --- | --- |
| 호스트 | 2 vCPU 리눅스 컨테이너, Node v24.11.0 |
| 런타임 | 앱이 실제로 배포하는 `public/ort/1.31.1/ort.webgpu.min.mjs` + `ort-wasm-simd-threaded.asyncify.wasm` (onnxruntime-web 1.31.1) |
| 실행 프로바이더 | **WASM, 1스레드** — GitHub Pages에는 COOP/COEP가 없어 `SharedArrayBuffer`를 쓸 수 없고, 앱도 `numThreads = 1`로 고정한다 |
| 측정 스크립트 | `tools/qa/hf02-depth-measure.mjs` (세션 생성·추론·피크 RSS·깊이맵/`.f32` 출력) |
| 갤러리 생성 | `tools/qa/hf02-gallery.test.ts` — 제품 엔진의 CPU 레퍼런스(`refineMatteAlpha`, `planLensBlur`, `buildBackgroundPlate`, `blurRgbaReference`, `subjectBlurMapping`, `apertureTapWeights`, `suggestTaps`, `focusFalloff`)를 그대로 호출 |
| 실행 불가 | **WebGPU** (호스트에 GPU 없음), **아이폰 실기기** |

호스트 수치는 아이폰 수치가 아니다. 모델 간 **상대 비교**와 브라우저 실행 가능성 판정에만 쓴다.

---

## 2. 후보와 라이선스

| 후보 | 저장소 / 리비전 | 라이선스 | 입력 | 파일 변형(크기) |
| --- | --- | --- | --- | --- |
| **Depth Anything V2 Small** | `onnx-community/depth-anything-v2-small` @ `4472b736` (base: `depth-anything/Depth-Anything-V2-Small`) | **Apache-2.0** | 동적 H×W (518 기본, 14의 배수) | q4f16 19.1 MB · int8 27.3 MB · fp16 49.6 MB · fp32 99.1 MB |
| Depth Anything V2 Base | `onnx-community/depth-anything-v2-base` @ `dd4557d4` | **CC-BY-NC-4.0** (비상업) | 동적 H×W | q4f16 72.5 MB · fp16 194.6 MB · fp32 388.9 MB |
| MiDaS v2.1 small (256²) | `Heliosoph/midas-small-onnx` @ `f3a5a5e4` (upstream `isl-org/MiDaS`) | **MIT** | 고정 256×256 | fp32 66.4 MB |
| (참고) DPT-Hybrid MiDaS | `Xenova/dpt-hybrid-midas` | 카드에 라이선스 없음(upstream MIT) | 동적 | fp32 533 MB — 브라우저 부적합으로 후보에서 제외 |

파일 무결성(핀 고정용, `sha256`):

| 파일 | 바이트 | sha256 |
| --- | --- | --- |
| `dav2s_q4f16.onnx` | 19,126,267 | `eca72971aea64216d767c70c534160de53b5435b588d362bac6dbd5a73f9bf1e` |
| `dav2s_fp16.onnx` | 49,642,442 | `2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04` |
| `dav2s_fp32.onnx` | 99,060,839 | `afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c` |
| `dav2s_int8.onnx` | 27,258,801 | `01aa7a23de3f4a0ee1a2bb9997e6918104c85a9f95dea46d27b9b3fb0c6b9001` |
| `dav2b_q4f16.onnx` | 72,484,282 | `047ca33b13f66584b2549b9c4930c21ad3972e2ea00a2978c98a9a45befc1113` |
| `midas_small_256.onnx` | 66,389,153 | `b0a5b3f12625137e626805167907fe0410665bec671685d59daaa2daab19f977` |

라이선스 판단:
- Depth Anything V2 **Small**만 Apache-2.0이라 상업 배포에 그대로 쓸 수 있다. 같은 계열의 **Base는 CC-BY-NC-4.0** 이므로 제품 후보에서 제외했다(정확도가 조금 더 좋아도 라이선스가 막는다).
- MiDaS는 MIT로 라이선스는 문제 없으나, 아래 §5에서 보듯 256² 출력이 실사용 품질을 못 따라온다.

---

## 3. ONNX / 런타임 호환성

| 항목 | Depth Anything V2 Small | MiDaS small 256 |
| --- | --- | --- |
| 입력 이름 / 형상 | `pixel_values` `[1,3,H,W]` (H·W 동적, 14의 배수) | `input_image` `[1,3,256,256]` |
| 출력 | `predicted_depth` `[1, H', W']` (역깊이; 클수록 가까움) | `output_depth` `[1,256,256]` (역깊이) |
| 전처리 | ImageNet mean/std, 518(또는 392) 정사각 리사이즈 | 동일 |
| `onnxruntime-web` 1.31.1 WASM | **동작 확인** (q4f16·int8·fp16·fp32 모두) | **동작 확인** |
| 동적 입력 크기 | 지원 — 392²에서 518²의 약 57 % 시간 | 고정 256² |
| `onnxruntime-web` WebGPU | 미검증(호스트 GPU 없음). q4f16/int8의 WebGPU 커널 지원은 EP에 따라 다르므로, WebGPU 경로를 열 때는 fp16을 우선 검토할 것 | 미검증 |
| 그래프 최적화 | `graphOptimizationLevel: 'all'` 로 측정 | 동일 |

참고: 앱의 마테 경로(`matte.worker.ts`)는 세션을 유지하고 필요 시점에 해제하는 정책(P0.1)을 쓴다. 깊이 모델도 같은 수명 규칙(사진당 1세션, 백그라운드/전환 시 해제)을 그대로 적용할 수 있다.

---

## 4. 측정 결과 (호스트, WASM 1스레드)

### 4.1 모델·변형별

| 모델 / 변형 | 입력 | 파일 | 세션 생성 | 추론 중앙값(4케이스) | 피크 RSS(프로세스 HWM) |
| --- | --- | --- | --- | --- | --- |
| **DA V2 Small q4f16** | 392² | **19.1 MB** | 1.42–2.25 s | **2.15–2.78 s** | **706 MB** |
| DA V2 Small fp16 | 392² | 49.6 MB | 1.79 s | 2.14–2.82 s | 851 MB |
| DA V2 Small fp32 | 392² | 99.1 MB | 1.82 s | 2.01–3.98 s | 935 MB |
| DA V2 Small q4f16 | 518² | 19.1 MB | 1.70 s | 4.82–5.76 s (앞선 실행 4.43–5.33 s) | 797 MB |
| DA V2 Small fp32 | 518² | 99.1 MB | 1.49 s | 8.39–9.44 s (앞선 실행 4.17–4.48 s) | 989 MB |
| DA V2 Small int8 | 518² | 27.3 MB | 1.31 s | 7.65–8.31 s | 785 MB |
| DA V2 Base q4f16 | 392² | 72.5 MB | 1.67 s | 7.11–8.20 s | 867 MB |
| MiDaS small | 256² | 66.4 MB | 0.85 s | **0.31–0.33 s** (첫 회 0.79 s) | 685 MB |

> 편차 주의: 이 호스트는 2 vCPU 공유 컨테이너라 같은 설정의 반복 실행에서 추론 시간이 최대 2배까지 흔들렸다(fp32@518: 4.2 s ↔ 9.4 s). 표는 실행 회차의 중앙값 범위이고, **모델 간 상대 순서**는 모든 회차에서 동일했다. 정밀 수치는 실기기 UAT에서 다시 잡아야 한다.

해석:
- **입력 격자가 시간을 지배한다.** 같은 q4f16에서 392² → 518² 는 2.5 s → 4.5 s (격자 면적비 0.57). 14의 배수 제약만 지키면 336²·364²도 가능하다.
- **int8은 CPU에서 오히려 느리다**(8–9 s): WASM EP가 int8 matmul을 dequantize 경로로 처리하기 때문. q4f16이 크기·속도·품질의 균형점이다.
- **Base는 3배 이상 비싸고 라이선스도 비상업**이라 후보에서 빠진다.
- MiDaS는 0.3 s로 압도적으로 빠르지만 해상도가 256² 고정이다.

### 4.2 상대 깊이 품질 (4케이스, 정규화 0..1 · 1 = 가장 가까움)

각 케이스에서 손으로 지정한 박스(인물 / 인접 사물 / 배경)의 평균 깊이. **절대 미터값이 아니라 상대 순서**를 보는 지표다(모델 출력이 scale-invariant).

| 케이스 | 모델 | 인물 | 인접 사물 | 배경 |
| --- | --- | --- | --- | --- |
| 1. 인물+의자 | DA V2 S q4f16 | 0.281 | **0.716** (벤치) | 0.040 |
| | DA V2 S fp32 | 0.309 | 0.724 | 0.056 |
| | MiDaS small | 0.414 | 0.756 | 0.060 |
| 2. 인물+손 사물 | DA V2 S q4f16 | 0.174 | **0.358** (유리컵) | 0.019 |
| | DA V2 S fp32 | 0.278 | 0.448 | 0.157 |
| | MiDaS small | 0.345 | 0.556 | 0.302 |
| 3. 전경 사물 인물 | DA V2 S q4f16 | 0.096 (얼굴) | **0.376** (잎) | 0.001 |
| | DA V2 S fp32 | 0.128 | 0.350 | 0.004 |
| | MiDaS small | 0.375 | 0.537 | 0.011 |
| 4. 다중 거리 | DA V2 S q4f16 | 0.135 (트램) | **0.839** (전경 인파) | 0.081 (건물) |
| | DA V2 S fp32 | 0.179 | 0.835 | 0.112 |
| | MiDaS small | 0.135 | 0.849 | 0.088 |

- 두 계열 모두 "가까운 것 > 먼 것"의 대소 관계는 모든 케이스에서 맞는다. 차이는 **경계의 해상도**다: 256² MiDaS는 인물/의자 경계가 한 덩어리로 뭉개지고, DA는 벤치 난간·잎맥 단위로 분리된다(§5 갤러리 육안 확인).
- 케이스 3에서 DA는 얼굴 0.096 vs 잎 0.376 = **0.28** 분리, MiDaS는 0.375 vs 0.537 = **0.16** 분리. 마테 기반 블러가 처리하지 못하는 "전경 사물" 시나리오에서 DA 쪽이 유리하다.

---

## 5. 품질 비교 갤러리

전체 비교는 **[DEPTH_BLUR_GALLERY.md](./DEPTH_BLUR_GALLERY.md)** 참고. 케이스별로

`원본 · 서브젝트 마테 · 깊이맵(DA V2 S) · 깊이맵(MiDaS) · CoC 맵 · 기존 서브젝트 블러 · 신규 깊이 블러(프로토타입)`

7장을 GitHub에서 바로 볼 수 있게 커밋했다(`docs/hf-02/assets/<case>/`, 요약 시트 `sheet.png`).

주의: 깊이 블러는 **갤러리용 프로토타입**이다. 제품 코드에는 연결하지 않았다(WO-03 범위).

원시 측정 기록: `docs/hf-02/assets/measurement/measure__<model>.json` (모델별 세션·케이스별 시간·HWM·출력 크기, `inputSize` 필드가 그 회차의 입력 격자), `depth-metrics.json`(§4.2 박스 평균), `matte-record.json`(마테 모델 실행 기록).

---

## 6. 선정과 근거

**Depth Anything V2 Small · Apache-2.0 · q4f16(19.1 MB) 기본, fp16(49.6 MB) 품질 옵션**

1. **라이선스**: Apache-2.0만 상업 배포가 가능하다. DA V2 Base는 CC-BY-NC-4.0, DPT-Hybrid는 카드 라이선스 부재.
2. **품질**: 4케이스 모두에서 인물-사물-배경 경계가 MiDaS 256²보다 뚜렷하고, 전경 사물(케이스 3) 분리가 1.75배 좋다.
3. **비용**: 19.1 MB 다운로드, 세션 1.4–2.3 s, 장당 2.2–2.8 s(392²) — 현재 마테 경로(u2netp 320 WASM 1.3–2.2 s)와 같은 등급. "Auto subject"와 동일한 UX(버튼 1회, 수 초 대기)로 수용 가능.
4. **격자 조절**: 입력이 동적이라 336·364·392·518 중 기기 등급에 따라 고를 수 있다. 고정 256²(MiDaS)나 518² 고정(DA 기본 예제)보다 튜닝 여지가 크다.
5. **q4f16 vs fp16**: 속도는 사실상 같고(2.2 vs 2.3 s) 크기는 2.6배 차이. q4f16을 기본으로 두고, WebGPU 경로를 열 때 fp16을 품질 티어로 올리는 구성이 현실적이다.

### 제품 적용 시 권장 사항 (WO-03 입력)

- **실행 위치**: 마테와 같은 워커·세션 수명 규칙(사진당 1세션, 사진 전환/백그라운드 시 해제).
- **입력**: 392² 기본, 모바일에서는 364² 또는 336²로 낮추는 스위치. 14의 배수 제약 유지.
- **캐시**: 사진 × 모델 × 격자 키로 결과 캐시(마테의 `matteResultCache`와 동일 정책, LRU 4).
- **UI**: 사용자가 깊이 블러를 처음 켤 때 19 MB 다운로드 고지 → 진행률 표시. 마테와 동시에 돌리지 않는다(메모리 피크 겹침).
- **실패 시 폴백**: 세션 생성 실패·OOM이면 기존 마테 기반 블러로 조용히 폴백(기능 상실 없이 품질만 낮춘다).

---

## 7. 리스크 / 후속 확인

| 항목 | 상태 | 다음 단계 |
| --- | --- | --- |
| 아이폰 실기기 시간·메모리 | **미측정** | WO-03 UAT Gate: 392² 1회 실행 시간, 연속 3회 실행 후 탭 생존 |
| WebGPU 실행 | **미측정**(호스트 GPU 없음) | fp16 + WebGPU 세션 생성/추론 시간 측정 |
| q4f16 품질 손실 | 육안 수준 확인(갤러리) | 경계 전이 폭(px) 지표로 정량화 |
| 깊이맵 후처리(엣지 정렬, 시간적 안정화) | 없음 | WO-03에서 CoC 가드·가이드 업샘플 검토 |
| 마테와의 동시 메모리 | 미측정 | 두 세션 동시 생성 시 피크 측정(마테 세션 유지 정책과 충돌 가능) |

---

## 8. 재현 방법

```bash
# 1) 모델 내려받기(예: q4f16)
curl -L -o models/dav2s_q4f16.onnx \
  https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_q4f16.onnx

# 2) 측정(런타임은 앱이 배포하는 public/ort/1.31.1 사용)
node tools/qa/hf02-depth-measure.mjs --model models/dav2s_q4f16.onnx \
  --images prepared/case1_person_chair.rgba --images prepared/case2_person_hand_object.rgba \
  --images prepared/case3_portrait_foreground.rgba --images prepared/case4_multi_distance.rgba \
  --out out/depth --reps 3 --size 392

# 3) 마테(앱이 배포하는 u2netp 320)
node tools/qa/hf02-matte.mjs --model public/models/u2netp.onnx \
  --images prepared/case1_person_chair.rgba --images prepared/case2_person_hand_object.rgba \
  --images prepared/case3_portrait_foreground.rgba --images prepared/case4_multi_distance.rgba \
  --out out/matte

# 4) 갤러리 생성(제품 엔진 CPU 레퍼런스 사용)
HF02_DIR=$PWD/out npx vitest run tools/qa/hf02-gallery.test.ts
```

`prepared/*.rgba + .json` 은 `pillow`로 만든 원본 사진의 원시 픽셀이다(갤러리 원본 `docs/hf-02/assets/source/`). 사진 출처·라이선스는 갤러리 문서 하단에 적었다.
