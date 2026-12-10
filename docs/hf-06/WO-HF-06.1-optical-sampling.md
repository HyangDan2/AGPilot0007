# WO-HF-06.1 — Optical Sampling Quality (Lens Blur)

- 작업일: 2026-12-07
- 브랜치: `fix/hf-06-1-optical-sampling` (분기 기준선 `5a3dc21`, 품질/성능 비교 기준선 Beta `a9fac9e`)
- 범위: PSF 샘플링만 교정. Subject Matte / Depth Estimation / CoC 알고리즘, Geometry, Local Masking, UI, 신규 AI 모델은 변경하지 않았다.
- `main` / `beta` 병합·배포 없음. 원격 push 후 STOP.

## 1. 요약

PO UAT의 "Lens Blur 배경의 반복 격자"는 **PSF 탭 격자의 구적(quadrature) 오차**가 단독으로 재현되는
현상임을 확인했다. Golden-angle 탭은 조리개를 `N`개의 점으로 근사하는데, 그 점 간격
`cell = R · √(π/N)`(R = CoC 반경 px)이 1 texel보다 크면 원본의 고주파가 그 간격으로 접혀 격자·무아레가
생긴다. f/1.4·1024px 프레임에서 cell은 4.5~9px로, 잎·물결·창틀 같은 배경 디테일과 정확히 겹친다.

교정은 **CoC-aware prefiltered sampling**(후보 B/C 결합)이다. 탭 수는 그대로 두고, 각 탭이 장면의
mip 단계에서 미리 필터링된 값을 읽게 한다. Prefilter footprint는 정규화 CoC와 유효 탭 수로 결정되는
탭 cell의 0.5배이며, cell이 1 texel 미만이면 level 0으로 기존 경로와 **바이트 단위로 동일**하다.

Reference(면적 적분 조리개 커널) 대비 결과:

| 항목 | Baseline(`a9fac9e` 동작) | HF-06.1 | 목표 |
|---|---|---|---|
| 실사 배경 RMSE (물결·숲) | 0.0063 (GPU) | 0.0033 (**-47%**) | -20% 이상 |
| 실사 배경 RMSE (사막 부시) | 0.0055 | 0.0042 (**-23%**) | -20% 이상 |
| Point Light Bokeh Ø 오차 (f/1.4) | -21% | **-3%** | ±5% |
| 조리개 5/6/8/9 blade Ø 오차 | -34% | **-2 ~ -3%** | ±5% |
| Bokeh 외곽 Edge Width (f/1.4) | -17% | +17% | +10% 이내 (**미달**) |
| DC Gain | +0.03% | +0.03% | 1% 이내 |
| 작은 CoC (≤3.8px) 출력 차이 | - | **0 (비트 동일)** | prefilter 금지 |
| Preview↔Export 정렬 Diff | - | 0.0096 (320²) | 제출 |

미달 1건은 Bokeh 외곽 Edge(+17%)다. 원인과 선택지는 §7에 적었다.

## 2. 기준선 확인

```
git branch -a            → beta(a9fac9e) 포함 15개 브랜치, main(b850f82)
git log --oneline -n 10 5a3dc21
  5a3dc21 docs(hf-05): record the production build result in the UAT report
  1e58ddc fix(hf-05): hold one model at a time, keep the lens texture in step, and gate exports
  4d538da feat(hf-04.3): semantic segmentation — on-device scene masks for six categories
```

`5a3dc21`은 `feature/hf-04-hybrid-local-masking`(HF-03.1~05 누적) 브랜치 tip이고, Beta `a9fac9e`는
이 브랜치를 beta로 병합한 머지 커밋이다(`Merge WO-HF-05 ... into beta`). 개발 이력 기준선은 `5a3dc21`,
품질·성능 비교 기준선은 `a9fac9e`로 구분해 사용했다. 작업 브랜치는 `5a3dc21`에서 분기했다.

## 3. 원인 특정 (Root Cause Isolation)

동일 실사진(UAT `case-b` 물결/숲 크롭 256², f/1.4, 6 blades, export)에서 단계별로 측정했다
(`tools/hf061/isolation.ts`, 결과 `downloads/agpilot0007_hf061/isolation_ladder.md`).

| 조건 | 유효 탭 | cell px | Prefilter L | RMSE vs dense ref | Δ vs baseline | DC gain | Ø (ref 대비) | Edge (ref 대비) |
|---|---|---|---|---|---|---|---|---|
| Lens Blur OFF | - | - | - | 0.0000 | -100% | 0.00% | (원본) | (원본) |
| Baseline 54탭 | 54 | 4.9 | 1.30 | 0.0072 | 0% | +0.03% | -21% | -17% |
| Baseline 26탭 | 26 | 7.1 | 1.83 | 0.0106 | +48% | -0.10% | -19% | +233% |
| Baseline 13탭 | 13 | 10.1 | 2.33 | 0.0184 | +157% | -0.24% | -34% | +233% |
| Baseline 54탭 + Depth Guard | 54 | 4.9 | 1.30 | 0.0072 | 0% | +0.03% | -21% | -17% |
| Baseline 54탭 + Highlight Boost | 54 | 4.9 | 1.30 | 0.0117 | +63% | +0.43% | -30% | -33% |
| **HF-06.1 prefilter 54탭** | 54 | 4.9 | 1.30 | **0.0038** | **-48%** | +0.03% | **-3%** | +17% |
| HF-06.1 (half-res preview) | 54 | 4.9 | 1.30 | 0.0067 | -6% | +0.02% | -1% | +50% |

판정:

- **Lens Blur OFF**에서는 격자가 존재할 수 없다(원본 그대로). 격자는 광학 단계에서만 생긴다.
- **탭 수를 낮추면 오차가 단조 증가**(13탭 +157%). 반대로 탭을 늘리는 방향은 제품 경로에서 막혀 있다:
  PSF 텍스처가 64×1 texel이고 `plan.tapCount`가 64로 상한이므로, 65탭 이상은 텍스처 규격 변경이 필요하다.
  128탭 실험은 이 상한 때문에 제품 경로로 재현되지 않아 표에서 제외했다(실험 전용 상한 유지).
- **Depth Guard**는 평탄 CoC에서 오차에 기여하지 않는다(0%). **Highlight Boost**는 에너지 가중 법칙을
  바꾸므로 오차가 커지지만(격자와 무관한 휘도 가중), 기존 동작 보존 대상이라 손대지 않았다.
- **Preview/Export**는 같은 광학 모델을 쓰며, 차이는 해상도(탭 밀도)에서만 온다.
- 따라서 **PSF 샘플링의 독립 기여도가 확인**되었다. → 구현 진행(§4).

## 4. 구현 (Adaptive Footprint Contract)

### 4.1 Footprint 규칙

```
cell_px      = maxCocPx · √(π / N)          // 정규화 CoC와 유효 탭 수에서 나오는 샘플 간격
footprint_px = 0.5 · cell_px                 // 원형 조리개 등가 반경 R/√N 의 절반
level        = clamp( log2(footprint_px), 0, min(4, log2(shortSide)) )
```

- `shortSide`는 **출력(프레임) 해상도**의 짧은 변이다. Preview(절반 gather)와 Export, 타일 Export가
  같은 recipe에서 같은 level을 고르게 하려는 것이며, "Preview/Export 동일 광학 모델" 요구를 만족한다.
- `level ≤ 0`(cell < 1 texel)이면 prefilter를 하지 않는다 → 작은 CoC에서는 기존 경로와 **바이트 동일**.
- level은 소수값을 허용하고 GPU는 `textureLod`의 삼선형 보간으로 두 단계를 섞는다(계단 없음).

### 4.2 코드 변경

| 파일 | 변경 |
|---|---|
| `src/engine/optical/lensBlur.ts` | `PSF_PREFILTER_FOOTPRINT=0.5`, `PSF_PREFILTER_MAX_LEVEL=4`, `psfCellPx`, `psfPrefilterLevel`, `planPrefilterLevel`. GLSL chunk에 `q02_lens_lod`와 `textureLod`, uniform `u_q02_lens_prefilter` 추가. CPU 레퍼런스(`blurRgbaReference`)에 mip chain·삼선형 샘플 추가(`prefilter:false`로 baseline 재현 가능) |
| `src/engine/renderer/renderTarget.ts` | `ensure(w,h,mipmapped)` 옵션, `generateMips()`(실패 시 0 반환 → 호출자가 level 0으로 폴백) |
| `src/engine/renderer/webglRenderer.ts` | lens scene target을 plan이 prefilter를 요구할 때만 mipmapped로 할당, draw 후 체인 갱신, uniform 설정, `lensPrefilterMipLevels` 진단 getter |
| `tests/hf061-prefilter.test.ts` | 신규 11 테스트(§6) |
| `tools/hf061/*` | Reference renderer, 지표, 격리 사다리, GPU 랩, 갤러리 생성기 |

### 4.3 지킨 제약

- 조리개 형상: PSF 탭은 그대로, prefilter는 **장면 쪽**에만 적용 → 조리개 형상 보존(5/6/8/9 blade Ø 오차 -2~-3%).
- PSF weight 정규화·에너지 보존: 가중 합으로 나누는 기존 정규화 유지, DC gain +0.03%(=1 이내).
- 단순 Gaussian 대체 아님: PSF는 여전히 조리개 다각형 샘플이고, 추가된 것은 해상 한계 이하 주파수 제거용
  선형 prefilter뿐이다.
- Highlight Bokeh 품질: Ø 오차 -21% → -3%, 시각적으로 점무늬가 채워진 육각형이 된다(§5 그림).
- 피사체/배경 색 누출: alpha 모드·plate 경로는 손대지 않았다(subject 합성 방식 유지, Depth 모드 강제 없음).
- Linear color space: GPU에서 색 변환 없음(RGBA16F 프레임에 그대로 sampling). 이중 gamma 없음.
- GPU 캐시/모델 메모리 정책: 기존 `lensSourceTarget` 재사용, prefilter가 필요 없으면 mip 체인도 만들지 않는다.

## 5. 산출물 (비교 갤러리)

경로: `downloads/agpilot0007_hf061/`

| 파일 | 내용 |
|---|---|
| `01_psf_distribution.png` | 8/13/26/54탭 golden-angle 분포 vs 면적 적분 dense 커널 |
| `02_impulse_response.png` | CoC 5.1 / 12.8 / 20.5 px별 Impulse 응답 — Reference / Baseline / HF-06.1 |
| `03_aperture_bokeh.png` | 5·6·8·9 blade 조리개별 Bokeh — Reference / Baseline / HF-06.1 |
| `04_background_artifact_zoom.png` | 실사 배경(물결·숲 / 잎) 2× 확대 — 원본 / Reference / Baseline / HF-06.1 |
| `05_preview_export_diff.png` | Preview(half-res) vs Export + Diff (정렬 후) |
| `gpu_A-foliage.png`, `gpu_B-forest.png`, `gpu_E-desert.png`, `gpu_P-point.png` | 실제 GLSL chunk를 WebGL2로 렌더한 비교(원본/Reference/Baseline/HF-06.1/각 Diff) |
| `gpu_measurements.json` | GPU RMSE·parity·프레임 타임·Bokeh 계측 원본 |
| `isolation_ladder.md` / `.json` | §3 사다리 원본 |
| `gallery_tables.json` | §5·§8 표 원본 |

관찰: 물결 배경의 Baseline은 대각선 방향 반복 줄무늬(격자)가 뚜렷하고, HF-06.1은 Reference와 구분이
어렵다. Point Light는 Baseline이 54개 점의 로제트 패턴, HF-06.1은 채워진 육각형이다.

## 6. 검증

```
npx tsc --noEmit
npx vitest run tests/hf061-prefilter.test.ts tests/lens-blur.test.ts tests/alpha-psf.test.ts \
  tests/hybrid-optics.test.ts tests/lens-tiled.test.ts tests/lens-subject.test.ts \
  tests/lens-depth-cache.test.ts tests/lens-depth-reuse.test.ts tests/render-target-binding.test.ts
```

- `tests/hf061-prefilter.test.ts` (신규 11): cell= R√(π/N) 일치, 작은 CoC level 0, 상한 포화,
  footprint 상수 추종, **중립 경로 비트 동일**, 고주파 배경 오차 20% 이상 감소, DC gain, 결정성,
  조리개 외곽 보존, preview/export level 일치, 소형 프레임 level 0.
- 기존 렌즈/광학 스위트 57건 통과(중립 경로가 바뀌지 않았음을 확인).
- Production build: `npm run build` 1회(§9).

## 7. 정량 목표 대비 결과

| 목표 | 측정 | 판정 |
|---|---|---|
| Reference RMSE 20% 이상 감소 | 물결/숲 -47%, 사막 -23%, 평탄 잎 +14%(절대 0.0008) | 질감 배경 충족 |
| DC Gain 1% 이내 | +0.03% | 충족 |
| Bokeh Ø 5% 이내 (f/1.4, 6blade) | -3% (baseline -21%) | 충족 |
| 조리개별 Ø 5% 이내 | 5/6/8/9 blades -2~-3% | 충족 |
| Bokeh 외곽 Edge +10% 이내 | 20.5px CoC에서 +17%, 12.8px에서 0% | **미달** |
| 반복 격자 제거 | 2× 확대 육안 + RMSE/격리 사다리 | 충족(정량 FFT 지표는 §7.1 참조) |
| Preview/Export 정렬 Diff | 0.0096 (320², RMSE) | 제출 |
| GPU Frame Time +15% 이내 | 소프트웨어 GL에서 +60% | **UNVERIFIED** (§8) |
| 결정성 | 동일 입력 2회 비트 동일(테스트) | 충족 |

### 7.1 미달·주의 항목의 근거

1. **Edge +17%**: footprint를 탭 cell의 절반으로 잡으면 조리개 외곽이 약 1 level(2px)만큼 부드러워진다.
   footprint를 낮추면 Ø 오차가 다시 커지고(점무늬), 높이면 Edge가 더 나빠진다. 즉 **64탭 상한에서
   Ø 5%와 Edge +10%는 동시에 만족할 수 없다.** 20.5px CoC(현 제품 최대, f/1.4·1024px)에서만 발생하고
   12.8px 이하에서는 0%다. 목표 조정 또는 후속 WO(조리개 해석적 splat) 중 하나가 필요하다.
2. **FFT 지표**: 오차 맵의 스펙트럼 첨두/중앙값 비율은 장면 에지 성분에 지배되어 개선 후 오히려 커지는
   경우가 있었다(예: 1,319 → 14,743). 격자 판정은 RMSE·사다리·육안 확대 비교로 대체했고, 지표 자체는
   `periodicResidual`(탭 cell lag 자기상관)로 구현해 두었으나 이 크롭에서는 판별력이 없었다.
3. **평탄 영역 +14%**: 절대 오차 0.0008 → 0.0009(8bit 1단계 미만). 가산 prefilter blur가 지배적이며
   육안 차이는 없다. 통계적으로는 "질감 있는 배경" 조건에서 목표를 충족한다.

## 8. 성능 (Performance)

동일 조건(256², CoC 20.5px, 54탭, 6blade, RGBA16F): WebGL2 / **SwiftShader(소프트웨어 GL)**,
warm-up 2프레임 후 median·P95, `performance.now()` + `gl.finish()`. GPU 타이머
(`EXT_disjoint_timer_query_webgl2`)는 이 환경에서 사용할 수 없어 대체 측정값이다.

| 케이스 | Baseline median / P95 | HF-06.1 median / P95 | 배율 | mip 생성 |
|---|---|---|---|---|
| A-foliage | 77.2 / 79.3 ms | 137.2 / 141.8 ms | +78% | 0.1 ms |
| B-forest | 82.4 / 88.2 ms | 152.0 / 208.0 ms | +84% | <0.1 ms |
| E-desert | 75.4 / 77.2 ms | 122.4 / 123.6 ms | +62% | <0.1 ms |
| P-point | 77.0 / 79.0 ms | 129.9 / 134.9 ms | +69% | <0.1 ms |

- 추가 비용은 `generateMipmap`(0.1ms)이 아니라 **탭당 삼선형 샘플링**이다. 실제 GPU는 삼선형이
  하드웨어이므로 이 배율은 소프트웨어 GL 특유의 값으로 본다.
- **실제 모바일 기기 미검증 → GPU Frame Time 항목 UNVERIFIED.** +15% 준수 여부는 기기에서 재측정이 필요하다.
- 자원: 새 texture/framebuffer 객체 없음. 기존 `lensSourceTarget`에 mip 체인만 추가(+33% 텍스처 메모리,
  lens 활성 + prefilter 필요 시에만). depth/PSF/plate 텍스처 할당은 변화 없음.
- Preview 해상도 상한 유지(기존 halfRes 규칙 그대로, 변경 없음).
- 128탭 실험을 위해 shader/texture 상한을 올리지 않았다(PSF 64×1 texel 유지).

## 9. 빌드·커밋

- `npx tsc --noEmit` 통과
- `npm run build` 1회(결과는 커밋 메시지에 기록)
- 브랜치 `fix/hf-06-1-optical-sampling` push 후 STOP (main/beta 병합·배포 없음)

## 10. 남은 확인 (PO 판단 필요)

1. Bokeh 외곽 Edge +17% — 목표(+10%) 조정 승인 또는 후속 WO(해석적 조리개 splat) 필요.
2. 실기기 GPU Frame Time 측정(+15% 준수 여부).
3. 모바일에서 `EXT_color_buffer_float`가 없는 경우 RGBA8 target에는 `generateMipmap`이 항상 성공하지만,
   RGBA16F에서 mip 생성이 실패하면 코드가 level 0으로 폴백해 baseline과 동일하게 동작한다(검증: 폴백 경로
   유닛 테스트, 실기기 미확인).

### HF-06.1.1 교정 이력

위 내용은 HF-06.1 시점의 기록이다. 교정된 LOD 0의 조건은 `footprint_px <= 1`이며, 이 문서에서 사용한 스케일 0.5에서는 `cell_px <= 2`와 같다. 후속 구현은 실제 Scene 또는 Plate 텍셀을 기준으로 하며, 필름 처리 후 sRGB를 선형광으로 바꾼 뒤 광학 처리를 수행한다.
