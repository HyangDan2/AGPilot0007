# WO-HF-02 · WO-03 — Hybrid Optical Engine (Depth-Aware Lens Blur)

제품에 실제로 들어간 구현을 설명하는 문서입니다. WO-04(런타임 자원 정책)와 WO-05(UI)는 같은 브랜치에서 함께 구현했습니다.

- 브랜치: `feature/hf-02-depth-aware-blur`
- 깊이 모델: **Depth Anything V2 Small** (Apache-2.0) — `q4f16` 기본 / `fp16` 품질 옵션 (WO-02 승인안)
- 비교 갤러리: [`DEPTH_BLUR_GALLERY.md`](./DEPTH_BLUR_GALLERY.md)
- QA 기록: [`docs/qa/hf-02-wo-03-05/README.md`](../qa/hf-02-wo-03-05/README.md)

---

## 1. 처리 구조

```
Original Image
  └─ Subject Matte            (기존 BiRefNet/U2-Netp → matteRefine 에지 정련)
  └─ Relative Depth Map       (Depth Anything V2 Small, 사진별 1회 추론 · 캐시)
      └─ Focus Depth Selection      (마테가 고른 초점면)
          └─ Circle of Confusion Map   (픽셀별 초점 이탈량, 근/원 분리)
              └─ Spatially Varying PSF   (기존 aperture 탭 테이블 재사용)
                  └─ Alpha-aware Compositing
                      └─ Final Image
```

| 단계 | 모듈 | 역할 |
| --- | --- | --- |
| 깊이 추론 | `src/engine/optical/depth.worker.ts`, `depthClient.ts`, `depthInference.ts` | 워커에서 1회 추론, 백분위 정규화로 `0=가까움 … 1=멀음` 상대장 생성 (m 환산 없음) |
| 초점 선택 · CoC | `src/engine/optical/hybridOptics.ts` | 마테 대표 심도 → 초점면, 클러스터 폭 → 초점 대역, 근/원 감쇠 기울기, 마테 경계 보호 |
| 계획 수립 | `src/engine/optical/lensPlan.ts` | 모드 분기 + 폴백 (깊이 없음 → 기존 Subject 플랜) |
| 렌더 | `src/engine/optical/lensBlur.ts` 기존 gather/PSF 그대로 | CoC 맵을 기존 depth 채널에 역산 패킹 |
| UI | `src/components/optical/LensBlurPanel.tsx` | Blur Mode, Focus point/range, 분석/캐시 상태 |

## 2. 초점(초점면과 초점 대역) 결정

- **초점면**: 마테가 덮는 픽셀(`alpha ≥ 0.6`)의 상대 심도 **중앙값**. 인물 옆 의자처럼 같은 심도면 선명하게 남고, 얼굴과 손에 든 사물이 같은 대역에 들어옵니다.
- **초점 대역**: 마테 심도 히스토그램에서 **가장 밀집한 연속 클러스터**의 폭(이웃 빈이 피크의 5% 이상인 동안 확장) + 양쪽 패딩 0.03. `p10–p90` 같은 백분위 폭을 쓰지 않는 이유: 마테가 전경 사물(얼굴 앞 잎사귀)을 삼킨 사진에서는 폭이 화면 전체로 늘어나 "전부 선명"이 되기 때문입니다. 클러스터 기준이면 잎은 별도 클러스터로 떨어져 대역 밖에 남습니다.
- **수동 조작**: `depthFocus`(0..1) / `depthFocusRange` 값이 있으면 자동 계산을 대체합니다. UI의 `Subject` 버튼이 `null`로 되돌립니다.
- **마테 미검출 프레임**: 마테 픽셀이 1% 미만이면 화면 전체 중앙값 + 넓은 대역(0.2)의 "장면 초점"으로 폴백합니다(가장 가까운 것을 초점으로 삼지 않음).

## 3. CoC (Circle of Confusion) 맵

픽셀별 상대 심도 `d`, 초점면 `f`, 대역 폭 `r`에 대해

```
nearEdge = f - r/2,  farEdge = f + r/2
d < nearEdge :  t = smoothstep(0, 1, (nearEdge - d) · nearGain / nearFalloff)
d > farEdge  :  t = smoothstep(0, 1, (d - farEdge) · farGain  / farFalloff)
그 외        :  t = 0
CoC = maxCoc · t
```

- **근/원 분리**: `nearGain = 1.6`, `farGain = 1.0`. 전경은 렌즈에서 빠르게 벗어나고, 상대 심도장의 원경은 압축되므로 같은 변위에서 전경이 더 빨리 흐려집니다. 전경/후경 Blur가 구분되는 지점입니다.
- **기울기 적응**: `nearFalloff` / `farFalloff`는 사진마다 장면의 p5/p95와 대역 경계 사이 거리의 60%로 맞춥니다(0.05–0.4 클램프). 고정 기울기를 쓰면 일반 사진에서 0.2 심도만 벗어나도 최대 블러에 붙어 "거리별 그라데이션"이 사라집니다.
- **상한**: `maxCoc = 0.08 / aperture × blurAmount`, `MAX_COC_AT_F1` 클램프. 기존 aperture PSF 탭 테이블(`apertureTapWeights`, `suggestTaps`, `psfTextureData`)을 그대로 재사용합니다.
- **마테 보호**: `alpha`가 높은 픽셀은 CoC를 90%까지 깎습니다. 두 조건을 함께 봅니다.
  1. **경계**: `4·a·(1-a)`가 큰 반투명 실루엣은 항상 보호 — 깊이맵이 1–3px 어긋나도 Halo가 생기지 않게.
  2. **초점 대역 근접**: 대역에서 약 0.6–1.6 램프 이상 떨어진 마테 내부 픽셀은 보호하지 않음 — 마테가 삼킨 전경 사물(얼굴 앞 잎)은 흐려지고, 인물 본체는 대역 안이라 선명합니다.

## 4. 기존 엔진 재사용 방식 (전면 재작성 금지)

기존 셰이더는 `CoC = maxCoc · smoothstep(0,1,(|d - focus| - range/2)/falloff)` 하나만 압니다. CoC 맵을 그대로 전달할 유니폼을 새로 만들지 않고, **초점 0.5 / 대역 0 / 기울기 0.5**를 골라 다음 역함수로 깊이 채널에 패킹했습니다.

```
packed d = 0.5 + 0.5 · smoothstep⁻¹(CoC / maxCoc)      (0.5 … 1.0)
```

- 셰이더·CPU 레퍼런스(`blurRgbaReference`)·탭 테이블·PSF 텍스처는 수정 없이 같은 곡선을 재현합니다. 단위 테스트가 `encode → decode` 왕복을 1e-4 이내로 고정합니다.
- 추가한 셰이더 변경은 두 개의 조건부 유니폼뿐입니다.
  - `u_q02_lens_alpha_guard`: 탭이 마테 경계를 넘으면 가중치를 깎음(Halo·Ghosting·색 오염 억제).
  - `u_q02_lens_plate_mode` / `u_q02_lens_alpha_composite`: 깊이 모드는 **장면을 직접 gather**하고(작은 CoC 픽셀이 자기 이웃을 봐야 함) 마테로 최종 합성하지 않습니다(선명도는 CoC가 결정). 기존 Subject 모드는 두 값 모두 1이라 출력이 바이트 동일합니다.

## 5. WO-04 — 런타임 자원 정책

- **동시 상주 금지**: `src/engine/optical/modelResidency.ts`. 깊이 세션을 만들기 전에 `claim('depth')`가 마테 세션을 순차적으로 해제하고(해제 완료를 await), `Auto subject`는 `claim('matte')`로 깊이 세션을 먼저 해제합니다. 두 세션이 동시에 살아있는 경로가 없습니다.
- **사진별 캐싱**: `depthResultCache.ts` (사진 × 모델 × 격자, LRU 4장, 392² ≈ 0.6MB/장). Aperture·Bokeh·Blur Amount·Focus 슬라이더는 캐시된 장을 재계획만 하고 **재추론하지 않습니다**(`tests/lens-depth-mode-panel.test.tsx`가 분석 1회를 고정).
- **품질/해상도 분리**: 기본 q4f16 · 데스크톱 392² / 폰 336²(14의 배수 스냅), 품질 티어 fp16. 티어를 바꾸면 세션을 해제한 뒤 다시 빌드합니다.
  - 배포 자산: q4f16(19.1MB)은 `public/models/`에 커밋했고, fp16(49.6MB)은 이 환경의 푸시 경로(Git Data API)가 66MB base64 페이로드를 거부해 아직 저장소에 없다. 품질 티어는 같은 sha256으로 고정된 업스트림 URL에서 받아오며, 같은 파일을 `git push`로 추가하면 자동으로 same-origin을 쓴다. 브라우저에서 HF CORS 실제 확인은 미검증이다.
- **실패 폴백**: 추론 실패·깊이맵 없음이면 `planLensStage`가 기존 Subject 기반 PSF 플랜으로 폴백하고 패널이 사유를 표시합니다. 깊이가 "전부 초점"이면 Subject 블러로 대체하지 않고 **선명(무효과)** 으로 둡니다(사용자가 요청하지 않은 인물 모양 블러를 만들지 않음).
- **모바일 안정성**: 깊이 워커도 세션만 해제하고 워커·런타임 모듈은 유지하며, 사진 전환·이탈 시 해제합니다. WO-01의 마테 수명 규칙(진행 중 추론 보호, 페이지 숨김 해제)은 그대로입니다.

## 6. WO-05 — UI

- 기존 Lens Blur 패널 유지: `Auto subject`, `Add/Remove Brush`, `Blur Amount`, `Aperture`, `Bokeh Shape`.
- **Blur mode**: `Subject` / `Depth`. 기존 레시피는 `subject` 기본값으로 출력 동일.
- Depth 모드에서만: `Analyze depth`(최초 1회, 다운로드 고지), `Depth map` 상태/진행, 품질 선택, `Focus point`, `Focus range`, `Subject`(자동 초점 복귀), `Clear depth`.
- Radial Depth·Legacy Focus UI는 재활성화하지 않았습니다(진입점 없음 유지, Geometry/Local Masks도 계속 숨김).

## 7. 검증

- `npx tsc --noEmit` 통과.
- 범위 한정 Vitest: 렌즈·마테·렌더러·익스포트 관련 19개 파일 190건 + 신규 6개 파일 57건 통과(상세는 QA 문서).
- 4개 대표 사례 갤러리를 제품 엔진 경로로 생성: `docs/hf-02/assets/case*/`.

## 8. 남은 한계 (실측/실기기 미확인)

1. **상대 심도의 한계**: DA V2 Small은 사진에 따라 인물과 배경의 심도 차를 좁게 줍니다(예: 사례 3 초상은 인물 0.82 vs 배경 0.90). 초점 대역이 그 간격보다 넓으면 배경이 덜 흐려집니다. 모델을 바꾸지 않고 해결할 수 없는 부분은 문서에 남겼습니다.
2. **WebGPU 미측정**: 호스트에 WebGPU 어댑터가 없어 WASM(1스레드) 수치만 있습니다. WebGPU 경로를 열 때 fp16 우선 검토가 필요합니다.
3. **실기기 미검증**: iPhone/Android에서 깊이 추론 1회(모델 19MB + 세션 약 1.4s + 추론 2.2–2.8s)와 마테 세션 교대 해제를 실측하지 않았습니다. UAT 게이트는 QA 문서에 적었습니다.
4. **빌드**: 이 컨테이너의 `RLIMIT_DATA=2GB`에서 `vite build`가 실패할 수 있습니다(WO-01/02와 동일 원인). CI 결과로 확인해야 합니다.
