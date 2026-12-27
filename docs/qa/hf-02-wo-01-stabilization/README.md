# WO-HF-02 · WO-01 — 기존 기능 안정화 (모바일 프리징 · 반복 추론)

- 대상: `HyangDan2/AGPilot0007` · `beta` @ `3fa66c2` (WO-HF-01.3 + P0/P0.1/P0.2 핫픽스 이후 상태)
- 작업 브랜치: `feature/hf-02-depth-aware-blur`
- 범위: Auto Subject(누끼)·PSF 렌즈 블러 엔진 보존, Add/Remove 브러시 보정 검증, Geometry/Local Masks 비노출 확인, 모바일 프리징·반복 추론 결함 수정
- 상태: 코드·단위 테스트까지 완료. **아이폰 실기기 검증은 WO-03 UAT 대기**(§6).

---

## 1. 발견 → 수정 요약

| # | 발견 | 근거 | 수정 |
| --- | --- | --- | --- |
| F1 | **브러시 보정이 메인 스레드를 수백 ms~수십 초 붙잡는다** | 512 격자에서 200포인트 스트로크 1개 합성이 **1.69 s**, add+erase 두 개면 **3.38 s**, 16개면 **37.7 s**(호스트 측정). 패널은 스트로크가 멈출 때마다(150 ms 디바운스) 이 합성을 **UI 스레드에서** 실행한다 | ① 스탬프 방식 래스터라이저(세그먼트 bbox 스탬프 + 코어 조기 종료)로 **30–45배** 빠르게 ② 합성 자체를 **워커로 이동**(`refine` 메시지가 스트로크 스택을 받아 워커에서 `composeMaskStack` + `composeMatteAlpha`) |
| F2 | 워커의 `running` 카운터가 **감소만 하고 증가하지 않는다** (refine 경로) | `matte.worker.ts` `handleRefine` finally의 `running -= 1` 에 대응하는 증가가 없음 → 값이 음수로 내려가고, 다음 `run` 도중 `release` 메시지가 "실행 중 아님"으로 판정되어 **추론 도중 세션을 해제**할 수 있다(반복 추론 크래시의 잠재 원인) | refine·init(prewarm) 구간에서 `running += 1` / `-= 1` 대칭화 |
| F3 | 빠른 연속 스트로크가 **오래된 refine을 큐에 쌓는다** | `refine()` 은 단건 직렬화만 하고 대기 요청을 합치지 않는다. 스트로크 N개 → refine N개 → 밀린 결과가 순차 적용 | `refineMatte()` 도입: **latest-wins** 합성 큐(대기 중 payload 교체, 모든 대기자에게 최신 결과 resolve) |
| F4 | `dispose()` 가 진행 중 프로미스를 **정리하지 않는다** | `pending.clear()` 만 수행 → 종료된 워커의 응답을 기다리는 프로미스가 영원히 pending → 패널이 "실행 중"에서 멈출 수 있다 | dispose/cancel 에서 대기 중인 refine·send 프로미스를 모두 reject |
| F5 | 백그라운드/이탈 시 **세션을 들고 다음 방문으로 넘어간다** | P0.1 기록 §10의 남은 위험. `pagehide`/`visibilitychange` 핸들러 없음 | `matteLifecycle.ts` 신규 — 모바일에서 `pagehide` + hidden `visibilitychange` 에 세션 release(워커·런타임은 유지, 가중치는 Cache Storage 유지) |
| F6 | Add 브러시로 **인접 사물(의자) 보호가 실제로 되는지** 검증 부재 | 브러시 보정은 있었지만 "인물 옆 의자를 보호 영역에 넣는다"는 시나리오 테스트가 없었다 | `tests/lens-brush-protection.test.ts` 신규 — 합성→정련→렌즈 플랜 깊이 필드까지 실제 경로로 검증(§3) |
| F7 | Geometry / Local Masks 노출 여부 | `FEATURE_VISIBILITY.geometry=false`, `localMasks=false`, `PhaseTools`/`MobileControls`에 렌더러·진입점 없음(코드 검색으로 확인) | 변경 없음(현행 유지). `tests/featureVisibility.test.ts` 통과 |

---

## 2. 변경 파일

| 파일 | 변경 |
| --- | --- |
| `src/engine/local/maskRaster.ts` | `rasterizeBrushCoverage`(스탬프 래스터라이저) 추가, `rasterizeMask`/`composeMaskStack`/`composeMaskStackRegion` 이 브러시 마스크에 이를 사용. 누적은 double로 해 참조 구현과 **float32 저장값까지 동일** |
| `src/engine/optical/matteClient.ts` | `refineMatte({ baseAlpha, add, erase, guide })` 추가, latest-wins 합성 큐, dispose/cancel 정리, `releaseSession('hidden')` |
| `src/engine/optical/matte.worker.ts` | refine 메시지가 스트로크 스택을 받아 **워커에서 합성** 후 정련, `running` 대칭화, init 구간도 카운트 |
| `src/engine/optical/matteProtocol.ts` | refine 요청에 `baseAlpha`/`add`/`erase` 추가, 응답에 `lowAlpha`/`lowSize`/`refineMs`/`composeMs` |
| `src/engine/optical/matteLifecycle.ts` | **신규** — pagehide/visibilitychange 세션 해제(모바일 한정) |
| `src/components/optical/LensBlurPanel.tsx` | 보정 효과가 `refineMatte`(워커 합성) 사용, 수명주기 해제 훅 장착, 메인 스레드 `strokeCoverage`/`composeMatteAlpha` 제거 |
| `tests/mask-raster-brush.test.ts` | **신규** — 참조 구현 동등성(비트 단위) + 비용 예산 |
| `tests/matte-session-lifecycle.test.ts` | **신규** — pagehide/hidden/복귀/데스크톱 무시 |
| `tests/lens-brush-protection.test.ts` | **신규** — 인물+의자 보호, 삭제, 정련 후 유지, 깊이 필드 |
| `tests/matte-client.test.ts` | 확장 — refineMatte payload, latest-wins, dispose 정리 |

Auto Subject 모델 선택(`planMatteRuntime`), 데스크톱 512 체인, PSF/플레이트/컴포짓 셰이더는 **손대지 않았다**.

---

## 3. 브러시 보호 동작 검증 (F6)

`tests/lens-brush-protection.test.ts` 가 실제 경로(`composeMaskStack` → `composeMatteAlpha` → `refineMatteAlpha` → `planLensBlur`)로 확인하는 것:

1. **인물 + 의자**: 마테에 없는 의자 영역(0.72, 0.55)에 Add 스트로크 → 합성 알파 204/255(flow 0.8 1회), 두 번 겹치면 245+ → 렌즈 플랜 깊이 필드에서 **초점 대역(깊이 < focusRange/2)** 에 들어와 흐려지지 않는다. 같은 알파에서 화면 구석 배경은 최대 CoC.
2. **Remove**: 인물 위를 지우면 해당 영역이 배경 대역으로 돌아가 흐려지고, 나머지 인물은 255 유지.
3. **정련 후 유지**: 가이드(의자/인물 경계가 있는 합성 이미지)로 `refineMatteAlpha` 를 돌려도 추가 영역이 200 이상으로 남는다(관절형 양방향 업샘플이 스트로크를 지우지 않음).
4. **깊이 필드**: `alphaDepthField` 에서 의자 위치 깊이 < 0.25(초점 대역).

즉 "인물 옆 의자를 보호 영역에 수동 추가"는 **한 번의 스트로크로 80 %, 두 번으로 완전 보호**가 되고, 뷰포트 블러에도 즉시 반영된다.

---

## 4. 성능 측정 (호스트, Node 24, 2 vCPU)

`composeMaskStack` — 200포인트 스트로크, add/erase 스택:

| 격자 / 스트로크 수 | 변경 전 | 변경 후 | 배수 |
| --- | --- | --- | --- |
| 320² (모바일 u2netp) 2개 | — (512 기준 추정 1.3 s) | **56–70 ms** | — |
| 320² 6개 | — | 114–160 ms | — |
| 320² 16개 | — | 327–377 ms | — |
| 512² (데스크톱) 2개 | **3,379 ms** | **98–143 ms** | **~30×** |
| 512² 6개 | 11,250 ms | 295–366 ms | ~35× |
| 512² 16개 | 37,658 ms | 765–923 ms | ~45× |
| 1024² 2개 | 14,714 ms | (미측정, 선형 비례) | — |

추가로 이 합성은 이제 **워커 스레드**에서 실행되므로, 남은 시간은 UI 프레임에 영향을 주지 않는다. 패널이 메인 스레드에서 하던 일은 스트로크 상태 갱신과 결과 알파 적용뿐이다.

---

## 5. 검증 결과

| 검증 | 결과 |
| --- | --- |
| `npx tsc --noEmit` | **통과** |
| 범위 한정 Vitest (마테·브러시·렌즈·마스크·가시성 **27파일**) | **215 통과** |
| 신규 WO-01 테스트 | `mask-raster-brush` 4, `matte-session-lifecycle` 4, `lens-brush-protection` 4, `matte-client` 6 — **전부 통과**(위 27파일/215건에 포함) |
| `npm run build` | **컨테이너 자원 한계로 미완**(§7). `tsc` 통과, `vite build` 가 1,826 모듈 변환 후 청크 렌더 단계에서 V8 OOM / 서비스워커 쓰기 `EAGAIN`. 소스 변경과 무관한 환경 제약(동일 커밋에서 1회 `✓ built in 20.14s` 성공 기록 있음) |
| Geometry/Local Masks 비노출 | 코드 검색·`featureVisibility.test.ts` 로 확인(진입점 없음) |

---

## 6. 남은 검증 (WO-03 UAT Gate)

| # | 항목 | 기대 |
| --- | --- | --- |
| G1 | 아이폰에서 Auto subject 1회 | 진행 문구 갱신, 프리징 없음, `Diagnostics` 채워짐 |
| G2 | 같은 사진에서 5회 연속 실행 | 2회차부터 `session reused`, 탭 생존 |
| G3 | 브러시로 의자 보호 3~4스트로크 | 스트로크 후 프레임 드랍 체감 없음(합성이 워커), 의자가 선명하게 유지 |
| G4 | 사진 3장 연속 전환 | 전환마다 release 1회, 크래시 없음 |
| G5 | 홈으로 나갔다 10분 후 복귀 | `pagehide`/hidden 에서 세션 해제 로그, 복귀 후 첫 실행 성공 |

---

## 7. 빌드 환경 메모 (WF-02 작업 중 관찰)

이 컨테이너는 `RLIMIT_DATA = 2 GB` 이고 Node 24 + V8 포인터 압축 케이지 예약 때문에 **Vite 빌드의 청크 렌더 단계에서 힙이 약 300 MB에서 더 자라지 못한다**(`MarkCompactCollector: young object promotion failed`). 같은 조건에서 서비스워커 쓰기는 `EAGAIN` 으로 실패하기도 했다. 우회 옵션(`--max-old-space-size`, `--max-semi-space-size`, `--v8-pool-size`, `--single-threaded`, `--minify false`)을 모두 시도했고, 한 번은 `✓ built in 20.14s` 로 완주해 `dist/`(166 MB, 모델·ort 포함)를 만들었다.

**소스 문제가 아님**을 보이는 근거:
- `tsc` 및 1,826 모듈 변환은 매번 성공하고, 실패 지점은 항상 번들 **생성/압축** 단계다.
- 같은 머신에서 단순 Node 스크립트도 힙 300 MB 근처에서 동일 OOM이 재현됐다(환경 변동).
- 빌드 실패 후에도 `dist/index.html`, `assets/*`, `models/*`, `ort/*` 가 생성되어 있었다.

CI(전체 체크아웃 + 정상 메모리)에서는 영향이 없을 것으로 보나, **로컬 빌드 통과를 주장하지 않는다**. GitHub Actions에서 이 브랜치로 `npm run build` 를 한 번 돌려 확인하는 것을 권한다.
