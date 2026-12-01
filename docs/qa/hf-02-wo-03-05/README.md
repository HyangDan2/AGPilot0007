# WO-HF-02 · WO-03~05 — QA 기록 (깊이 인식 하이브리드 블러)

컨테이너에서 실제로 돌린 결과만 적었습니다. 실기기(UAT)와 CI는 이 환경에서 확인할 수 없어 구분해 표기합니다.

## 1. 정적 검증

| 항목 | 결과 |
| --- | --- |
| `npx tsc --noEmit` | **통과** (오류 0) |
| `npx esbuild src/engine/optical/depth.worker.ts --bundle` | **통과** (31,703 B, 워커 청크 번들 확인) |
| `npx vite build` | **실패** — 컨테이너 `RLIMIT_DATA=2 GiB`에서 V8 힙이 250–300 MB 부근에서 멈춤. 아래 §4 참고 |

## 2. 범위 한정 Vitest

렌즈·마테·렌더러·익스포트 관련 25개 파일 **237건 전부 통과**.

신규 6개 파일 47건:

| 파일 | 건수 | 고정하는 계약 |
| --- | --- | --- |
| `tests/hybrid-optics.test.ts` | 21 | 초점 선택(의자·손 사물·전경 사물·폴백), CoC 곡선(근>원, 대역 내 0), 마테 경계 보호, CoC 패킹 왕복, 깊이 스무딩, 플랜(탭 재사용·상한), 모드 디스패치/폴백, 타일 CoC 일치, 상태 정규화/검증 |
| `tests/depth-models.test.ts` | 5 | 승인된 두 티어만 존재, Apache-2.0·sha256 핀, 14 배수 격자, 티어 왕복 |
| `tests/depth-inference.test.ts` | 7 | 역깊이 → `0=가까움` 변환, 백분위 이상치 내성, 평면/NaN 프레임, 출력 격자, NCHW 정규화, 리샘플/영역 |
| `tests/depth-runner.test.ts` | 8 | 요청 형태(격자·티어·URL), 단일 실행(single-flight), 오류 코드, 세션 해제, **마테→깊이 순차 해제**, 실패한 해제가 클레임을 막지 않음 |
| `tests/depth-result-cache.test.ts` | 3 | (사진·모델·격자) 키, LRU 4장, 사진 단위 삭제 |
| `tests/lens-depth-mode-panel.test.tsx` | 3 | 모드 토글, 명시적 분석 후 Focus point/range 노출, Subject 복귀 + 세션 해제 |

기존 회귀(요청 범위): `lens-blur`, `lens-subject`, `lens-tiled`, `lens-depth-reuse`, `lens-brush-protection`, `lens-photo-state`, `lensBlurHistory`, `cp4Contracts`, `cp4LensRecipe`, `cp4Renderer`, `engineContractCorrective`, `engineContracts`, `matte-client`, `matte-inference`, `matte-cleanup`, `mask-raster-brush`, `matte-session-lifecycle`, `featureVisibility`, `device-profile` — 모두 통과.

## 3. 품질 갤러리 (제품 엔진 경로)

```
HF03_DIR=$PWD/out npx vitest run tools/qa/hf03-gallery.test.ts
```

4개 케이스 × 6종(Original · Subject Matte · Depth Map · CoC Map · Subject blur · Depth blur) + 3×2 시트. 결과: [`docs/hf-02/DEPTH_BLUR_GALLERY.md`](../../hf-02/DEPTH_BLUR_GALLERY.md), 수치: `docs/hf-02/assets/gallery-summary.json`.

| 케이스 | 피복 | 초점면 | 대역 | near/far falloff | max CoC |
| --- | --- | --- | --- | --- | --- |
| 인물+의자 | 15.4 % | 0.303 | 0.350 | 0.050 / 0.312 | 19.1 px |
| 인물+손 사물 | 30.2 % | 0.713 | 0.350 | 0.198 / 0.076 | 19.0 px |
| 전경 사물 인물 | 49.0 % | 0.818 | 0.170 | 0.277 / 0.050 | 19.0 px |
| 다중 거리 | 3.4 % | 0.826 | 0.100 | 0.397 / 0.076 | 19.0 px |

관찰(정직하게):
- 사례 1·2·4: 의자·컵·거리 순서가 Subject 블러와 확실히 다르게 유지된다.
- 사례 3: 잎은 분리되지만, 원본이 이미 아웃포커싱이고 DA V2 Small이 인물(0.82)과 배경(0.90) 간격을 좁게 주어 배경 추가 흐림은 완만하다. 모델 한계로 문서화.
- 잎처럼 평평한 단색 피사체는 흐려져도 육안 차이가 작다(색은 같고 경계만 부드러워짐).

## 4. 빌드 (`npm run build` / `vite build`)

- 실패 지점은 항상 **번들 생성 단계**이며 소스 오류가 아니다: `tsc` 통과, esbuild 워커 번들 통과, Vite 변환은 진행되다 V8이 `NewSpace::EnsureCurrentCapacity Allocation failed — JavaScript heap out of memory`로 abort.
- 원인: 셸 `RLIMIT_DATA = 2,147,483,648` (2 GiB). V8 힙이 250–300 MB에서 더 못 자란다(데이터 세그먼트 한도에 먼저 걸림). WO-01/02와 **동일한 환경 제약**이다.
- 이번에 시도한 옵션: 기본, `--max-old-space-size=700/640/512`, `--max-semi-space-size=8/4/2`, `--v8-pool-size=0`, `--minify false`, `--jitless`(WebAssembly 비활성으로 Vite 자체가 로드 실패). 모두 실패.
- CI로 확인할 수 없다: 워크플로(`beta.yml`, `deploy.yml`)는 `beta`/`main` push에서만 돈다. 이번 작업은 `feature/hf-02-depth-aware-blur`에만 푸시하고 병합 금지이므로 트리거되지 않는다. **빌드 통과를 주장하지 않는다.** 병합 전 로컬/CI 1회 확인이 필요하다.

## 5. 실기기 UAT 게이트 (미실행)

D1. 데스크톱(Chrome) — Depth 모드 → `Analyze depth` 1회: 다운로드 19 MB, 세션 1.4 s, 추론 2.2–2.8 s 이내, 두 번째 사진은 캐시로 0회 추론.
D2. 데스크톱 — `Auto subject`를 깊이 분석 직후 실행: 깊이 세션이 먼저 해제되고(콘솔 `[Depth] releasing session residency`) 마테가 빌드된다.
D3. 아이폰 — 사진 전환 → Depth 분석 → 뒤로 가기/백그라운드 → 복귀: 탭 사망 없이 재개, 세션 재사용 또는 재빌드 1회.
D4. 아이폰 — Depth 분석 중 Blur amount/Aperture 슬라이더 연속 조작: UI 프레임 드랍 없음, 재추론 없음(콘솔 `[Depth] run` 1회).
D5. 익스포트 — Depth 모드에서 6000 px 익스포트(타일 경로): 타일 경계 이음매 없음, 미리보기와 같은 CoC 분포.

## 6. 알려진 제약

1. **fp16 품질 가중치 미커밋**: 49.6MB → base64 66MB 페이로드가 Git Data API에서 거부된다(`gh: input was too large`). 기본 q4f16(19.1MB)은 커밋됨. 품질 티어는 핀된 업스트림 URL에서 같은 sha256으로 받아오며, 브라우저 CORS 동작은 이 환경에서 확인하지 못했다.
2. WebGPU 미측정(호스트 GPU 없음) — WASM 1스레드 수치만 존재.
3. 실기기 미검증(위 UAT).
4. 상대 심도 모델의 사진별 압축(사례 3).
5. 빌드 미확인(§4).
