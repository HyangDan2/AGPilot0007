# P0.1 — 모바일 반복 추론 크래시 (AGPilot0007 / Film Studio)

- 브랜치: `feature/hf-01-2-model-upgrade` → `beta` (main 불변)
- 범위: 실기기 UAT 증상(최초 로딩 프리징 · 새로고침 후 정상 · `Auto Subject` 재실행 시 탭 크래시)의 원인 규명과 수정 9항목
- 상태: **UNVERIFIED — 실기기 iOS UAT 대기**. 이 문서의 "검증됨"은 코드·단위·호스트 측정까지이며, iOS 탭이 죽지 않는다는 판정은 §8의 UAT Gate 로만 닫힌다.

---

## 0. 검증 경계 (여기까지가 이 문서의 유효 범위)

| 항목 | 값 |
| --- | --- |
| 호스트 | 2 vCPU 리눅스 컨테이너, Node v22.14.0, Python 3.12 / onnxruntime 1.31.1 (CPU EP) |
| 실행한 검증 | `tsc --noEmit`, Vitest 84파일(672 테스트), `vite build`, `build:beta`, Python CPU 측정, ORT-web(WASM) Node 실행, 로더 메모리 벤치 |
| 실행 불가 | **실기기 iPhone** — 이 호스트에 없다 → `UNVERIFIED` |
| 실행 불가(환경) | Playwright 브라우저 실행(시스템 라이브러리 부재). 브라우저 레벨 스펙은 작성만 하고 이 호스트에서는 돌리지 않았다 |
| 기존 실패(무관) | `tests/raw*.test.ts` 5파일은 `node_modules` 심볼릭 링크(`/workspace/work-hf01/node_modules`) Vite fs deny 로 **변경 전과 동일하게** 수집 단계에서 실패 |
| 배포 산출물 주의 | `public/ort/1.31.1/*`는 이 체크아웃에 materialize 되어 있지 않다(partial clone + 413). CI 는 전체 체크아웃이므로 beta 배포에는 포함된다 |

호스트 측정값은 **아이폰 수치가 아니다**. 상대 비교(모델 A vs B, 재사용 vs 재생성)에만 쓴다.

---

## 1. 증상 재구성

실기기 UAT(아이폰, iOS Chrome/PWA = WebKit):

| # | 증상 | 재현 조건 |
| --- | --- | --- |
| S1 | 최초 모델 로딩 시 Freezing | 첫 `Auto subject` 클릭 (모델 다운로드 + 세션 생성 + 워밍업) |
| S2 | 새로고침 후 `Auto Subject` 정상 | 캐시된 가중치로 1회차 성공 |
| S3 | `Auto Subject` **재실행** 시 탭 크래시 | 같은 사진에서 두 번째 실행 |

기본 이미지 렌더링은 정상 → 원인은 모델 초기화·반복 추론의 **리소스 생명주기**.

---

## 2. 원인 분석 (코드 근거)

### 2.1 S3 — 재실행 크래시: "종료 후 재생성"이 2배 피크를 만든다

P0 핫픽스(`20a99de`)의 모바일 정책은 **런마다 전부 버리고 다시 만드는** 것이었다.

```
matteClient.segment()  finally { if (this.mobile) this.releaseIdle(); }   // 워커 terminate
matteClient.segment()  → releaseAfterRun: true                            // 워커가 세션 release
matte.worker.handleRun finally { if (releaseAfterRun) await releaseReady(); }
```

다음 클릭에서 일어나는 일:

1. `new Worker(...)` — 새 워커 컨텍스트(새 WASM 힙, 새 GPU 디바이스 후보)
2. `importOrt()` — vendored 런타임 모듈을 blob 으로 다시 평가 (1.31.1, 수 MB 소스 + wasm 바이너리 재로드)
3. Cache Storage 에서 가중치 재로드 + **SHA-256 재계산**
4. `InferenceSession.create()` — 그래프 파싱, 커널/셰이더 빌드, arena 할당
5. 워밍업 추론

문제는 4번이 **1회차의 arena 가 아직 반환되지 않은 상태**에서 일어난다는 점이다. `terminate()` 는 즉시 반환하지 않고, WebKit 은 탭 메모리 상한을 넘으면 **예외 없이 탭을 죽인다**. 실측(§4)에서 같은 그래프를 두 번 동시에 살리면 피크가 1.5~2배가 되는 것을 확인했다.

추가로, 당시 모바일이 실제로 선택하던 그래프가 최악이었다:

```
matte.worker.initialize()
  if (!navigator.gpu) throw 'WebGPU is not available'          // ① WASM 폴백 진입 자체가 불가
  candidates = [ selectRuntimeMatteModel(hasF16), u2netp-320 ]  // ② 모바일도 512 를 먼저 시도
selectRuntimeMatteModel(false) → birefnet-lite-512-fp32-compat  // 191.9 MB, 17,488 노드
```

`public/models/` 에 실제로 커밋된 것은 `birefnet-lite-512-fp16.onnx`(98 MB) 하나뿐이라, fp32 후보는 같은 오리진에 없고 → 업스트림(HF)에서 **191.9 MB** 를 받아 세션을 만든다. 17,488 노드 BiRefNet 은 §4.2 처럼 **2 GB 프로세스에서 첫 추론이 `std::bad_alloc`** 으로 죽는 크기다.

- C1 `matteClient.segment()` finally → `releaseIdle()` (런마다 terminate)
- C2 워커 `releaseAfterRun` + 클라이언트 terminate 중복 해제(`dispose` 메시지는 terminate 뒤라 처리되지 않음)
- C3 모바일 체인이 512(98/191 MB) 우선, WASM 폴백은 WebGPU 없으면 도달 불가
- C4 가중치 로더가 같은 바이트를 3중으로 들고 있음: chunk 배열 → 연속 복사 → `bytes.slice()`(캐시 put) → digest
- C5 진행률을 **청크마다** postMessage → 98~191 MB / 64 KB ≈ 1,500~3,000회 React 상태 갱신

### 2.2 S1 — 최초 로딩 Freezing

- C5(진행률 폭주)가 메인 스레드에서 1,500~3,000회 리렌더를 만든다. 다운로드가 긴 191 MB 경로에서 체감이 가장 크다.
- C4 로 워커 안에서도 피크가 파일 크기의 4~6배(§4.3: 183 MB 그래프 → 917 MB)까지 오른다. 워커 스레드지만 WebKit 메모리 상한은 탭 프로세스 단위라 그대로 압박이 된다.
- 첫 추론은 ORT arena 가 커지는 구간이라 1회차만 느리다(§4.1: 1회차 437 ms → 재사용 350 ms, arena 성장 포함).

### 2.3 S2 — 새로고침 후 정상인 이유

새 탭은 이전 탭의 arena 가 없다. 1회차는 "빈 탭 + 캐시된 가중치"라 통과하고, 같은 탭에서 두 번째 그래프를 만드는 순간(2.1) 상한을 넘는다. 증상 순서(S1 → S2 → S3)와 정확히 맞는다.

---

## 3. 수정 설계

### 3.1 소유권 규칙 (P0.1의 핵심)

| 자원 | 수명 |
| --- | --- |
| Worker | 앱/패널 수명. 런 사이에 **terminate 하지 않는다** |
| ONNX 런타임 모듈 | 워커당 1회 import, 유지 |
| Session (가중치/커널/arena) | 첫 추론에 생성, **런 사이 유지**. `release`(명시적/유휴 120초/사진 전환/Clear)에서만 해제 |
| 가중치 바이트 | Cache Storage (검증 후 1회 저장, 재사용 시 캐시 히트) |
| 누끼 결과 | 사진·모델별 결과 캐시(최대 4장) — 재추론 없이 즉시 재적용 |

### 3.2 세션 재사용 vs 추론 후 해제 — 비교와 채택

| | 재사용(채택) | 추론 후 해제(핫픽스) |
| --- | --- | --- |
| 이론 피크 | 모델 1개분 arena + 입력/출력 텐서 | 해제 직후 0 에 가깝지만, **재생성 시점에 이전 arena + 새 arena** |
| 실측(320 WASM, §4.1) | 세션 1개 + 3회 추론 피크 552 MB, 재사용 추론 350 ms | 두 세션 동시 = 826 MB (1.5×) |
| 실측(512 FP32, §4.2) | 세션 생성 1.8 s / 429 MB, 첫 추론에서 `bad_alloc` | 재생성마다 1.8 s + 429 MB 재지불 |
| 재실행 비용 | 0 (세션 재사용) | 캐시 히트 191 MB 재읽기 + SHA-256 + 세션 빌드 |
| 위험 | 유휴 시 메모리 점유 → 유휴 120초/사진 전환/Clear 에서 해제 | 브라우저가 이전 메모리를 반환하지 않으면 2배 피크 → 탭 사망 |
| iOS 판정 | **채택** | 기각 (S3 의 직접 원인) |

즉 "Worker 종료 ≠ GPU 메모리 반환"을 전제로, **해제는 재생성이 아니라 유휴에서** 한다. 해제 후에도 워커·런타임은 남아 있어 다음 사진의 첫 추론은 가중치 캐시 히트 + 세션 빌드만 지불한다.

### 3.3 모바일 경량 `U2-Netp` WASM 우선 — 비교 검증과 채택

데스크톱 정책은 **그대로**다: `512 FP16 → 512 FP32 → U2-Netp 320`.

| 축 | 512 FP16/FP32 (WebGPU) | **U2-Netp 320 (WASM)** |
| --- | --- | --- |
| 가중치 | 98.5 / 191.9 MB | **4.6 MB** |
| 그래프 | 17,490 / 17,488 노드, opset 17 | 소형, opset 11 |
| 세션 생성(호스트 CPU) | 512 fp32: **1,834 ms**, RSS 429 MB | **47 ms**, RSS 78 MB |
| 첫 추론(호스트 CPU) | 512 fp32: **`std::bad_alloc`** (2 GB 한계) | **437 ms** (3장 중앙값 420 ms) |
| ORT-web WASM(N도, 2 vCPU) | — | 생성 959 ms / 추론 3,567 ms (320², 1스레드) |
| 3회 추론 후 피크 RSS | 측정 불가(위 실패) | 552 MB (arena 성장 포함) |
| 품질(샘플 3장, 피복) | HF-01.2 5케이스: 인물 63.0%, hair-02 전이 12.74 px | 인물 15.8 / 10.8%, 전이 2.1 / 1.6 px |
| WebGPU 필요 | 필요 | **불필요** |
| iOS 판정 | 크래시 위험(2회차 재생성 시) | **기본 경로로 채택** |

- **품질**: 피복률만 보면 320 격자 U2-Netp 가 512 BiRefNet 보다 얇은 피사체를 놓친다(격자 1/1.6). 전이 폭(엣지 선명도)은 오히려 2 px 수준으로 좁다. 모바일 누끼는 "블러 마스크"이므로 이 트레이드오프를 수용하고, 품질이 중요한 사용자는 데스크톱 경로를 쓴다.
- **속도**: 호스트 CPU 0.42 s, ORT-web WASM 3.6 s(2 vCPU·1스레드). iOS 실기기 시간은 **미측정**이다. WASM 스레드(SharedArrayBuffer)는 GitHub Pages 의 COOP/COEP 부재로 쓸 수 없어 1스레드 고정이다.
- **전환 스위치**: UAT 비교용으로만 `localStorage['agpilot0007.matte.mobileModel']='quality'` → 모바일에서 512 WebGPU 경로를 먼저 시도. 기본값은 `auto`(= lite).
- **출력 헤드 검증**: 이 u2netp export 는 출력이 7개(사이드 출력 `1959`~`1965`, 모두 320² 이미 sigmoid)다. 파이프라인은 `session.outputNames[0]` 을 읽고 나머지 6개는 즉시 dispose 한다. 헤드별 비교(샘플 3장)에서 마지막 헤드는 전이 폭이 12~21 px 로 번져 마스크가 뭉개져 **0번 헤드를 유지**했다.

---

## 4. 호스트 측정 (스크립트: `tools/qa/p01-measure.py`, `tools/qa/p01-loader-bench.mjs`)

### 4.1 U2-Netp 320 (CPU EP, 1스레드, 작업 해상도 1024)

| 단계 | 값 |
| --- | --- |
| 세션 생성 | 47 ms (RSS 57.4 → 78.2 MB) |
| 추론(3장) | 437 / 420 / 405 ms (중앙값 420 ms) |
| 재사용 추론 | 350 ms |
| 3회 후 피크 | 552 MB (arena 성장 포함) |
| 재생성(첫 세션 살아있는 채로) | 44 ms, 두 세션 동시 피크 **826 MB (1.50×)** |

### 4.2 BiRefNet Lite 512 FP32

| 단계 | 값 |
| --- | --- |
| 가중치 | 191.9 MB |
| 세션 생성 | 1,834 ms (RSS 429 MB) |
| 첫 추론 | **실패** — `/decoder/.../GatherND_1` `std::bad_alloc` (호스트 2 GB RLIMIT) |
| 실패 후 RSS | 1,508 MB |

512 계열이 **2 GB 프로세스에서 추론조차 못 한다**는 것은 HF-01.2 기록과 일치한다. iOS 탭 상한은 이보다 훨씬 낮다.

### 4.3 로더 메모리 (183 MB 그래프, Node 22)

| 패턴 | 피크 증가 |
| --- | --- |
| 기존: chunk 배열 → 연속 복사 → `slice()` → digest | **+917 MB** |
| 변경: 단일 사전할당 버퍼 → `new Response(bytes)` → digest | **+739 MB** |
| "캐시 히트 + 재생성" 중첩(두 버퍼 동시) | **+1,105 MB** |

4.6 MB 경량 모델에서는 같은 패턴이 +22 / +24 / +33 MB 로, 모바일 기본 경로에서 로더 자체는 문제가 되지 않는다.

---

## 5. 필수 9항목 구현

| # | 요구 | 구현 | 근거/테스트 |
| --- | --- | --- | --- |
| 1 | 단계별 소요 시간 기록 | `MatteStageTimings`(cache/download/verify/module/session/warmup/infer/clean/refine/release/total) 워커 측정 → 결과 메시지 → 패널 `Diagnostics` 표 + `console.info('[Subject matte] timing(ms)', …)` | `tests/matte-mobile-policy.test.ts`(타이밍 전달), `tests/lens-panel-mobile-prewarm.test.tsx` |
| 2 | 중복 생성 점검·제거 | 런마다 terminate 재생성 제거, 워커 1개·세션 1개 재사용. 텐서는 `runMatte` 가 성공/실패 모두 dispose, 다중 출력 6개도 dispose. bitmaps 는 `finally` 에서 close | `tests/matte-tensor-lifecycle.test.ts`, `tests/matte-mobile-policy.test.ts`("reuses the same worker…") |
| 3 | Worker 종료 ≠ 메모리 반환 전제 | `release`(세션만) 와 `dispose`(워커 종료) 분리. 재생성은 유휴/사진 전환/Clear 에서만, 그것도 워커는 유지 | `matteProtocol.ts`, `matte.worker.ts` `releaseReady()` |
| 4 | 세션 재사용 vs 해제 비교 | §3.2 표 + §4 실측. 재사용 채택, 유휴 120초에 해제 | 이 문서 §3.2 / §4.1 |
| 5 | 중복 요청 차단(single-flight) | `segment()` 는 진행 중이면 **같은 Promise** 반환, `prewarm()` 도 dedupe. 버튼 비활성과 이중 방어 | `tests/matte-mobile-policy.test.ts`("single-flight") |
| 6 | 로딩/추론 중 버튼 비활성 | `matteRunDisabled = disabled \|\| !image \|\| busy \|\| (!mobile && gpuState!=='ready')`, `matte-timing`/`matte-clear` 도 busy 에서 비활성 | 패널 통합 테스트("disables the run button while a run is in flight") |
| 7 | 진행률·상태 표시, 메인스레드 프리징 제거 | 진행률을 워커에서 **100 ms/2 % 스로틀**, 단계 라벨(`Checking cached model` / `Downloading model 42% (41.2 / 94.0 MB)` / `Verifying` / `Preparing session` / `Warming up` / `Analyzing subject` / `Refining edges`). SHA-256·대용량 복사는 워커 안에서, 로더는 단일 버퍼 | `matte.worker.ts` `progress()`, `matteModel.ts` `readWithProgress`, §4.3 |
| 8 | 동일 사진 결과 재사용 + 명시적 Regenerate | `matteResultCache`(사진×모델 키, LRU 4). `Auto subject` 는 캐시 히트 시 추론 없이 적용, `Regenerate` 만 강제 재추론. Clear subject 는 해당 사진 캐시 삭제 | `tests/matte-result-cache.test.ts`, 패널 테스트("reuses a cached result…") |
| 9 | 모바일 U2-Netp WASM 우선 | `matteRuntimePolicy.planMatteRuntime()`: 데스크톱 체인 불변, 모바일 `auto` = `[u2netp/wasm]`(WebGPU probe 조차 안 함), `quality` 오버라이드 시 512 우선 | `tests/matte-runtime-policy.test.ts`, §3.3 |

추가로: `public/models/u2netp.onnx`(4.6 MB)를 저장소에 커밋해 **같은 오리진**에서 받도록 했다. 이전에는 커밋되지 않아 SPA fallback(HTML) 응답 → 업스트림 다운로드로 떨어졌다.

---

## 6. 변경 파일

- 신규: `src/engine/optical/matteRuntimePolicy.ts`, `src/engine/optical/matteResultCache.ts`
- 수정: `src/engine/optical/matteClient.ts`, `matte.worker.ts`, `matteProtocol.ts`, `matteModel.ts`,
  `src/components/optical/LensBlurPanel.tsx`, `src/stores/maskUiStore.ts`
- 자산: `public/models/u2netp.onnx`
- 측정/문서: `tools/qa/p01-measure.py`, `tools/qa/p01-loader-bench.mjs`, `docs/qa/p01-mobile-repeated-inference/`(이 문서 + `measure.json`)
- 테스트: `tests/matte-mobile-policy.test.ts`(재작성), `tests/lens-panel-mobile-prewarm.test.tsx`(확장),
  `tests/matte-runtime-policy.test.ts`(신규), `tests/matte-result-cache.test.ts`(신규)

---

## 7. 검증 결과 (호스트)

| 검증 | 결과 |
| --- | --- |
| `tsc --noEmit` | 통과 |
| `npx vitest run` | **84 파일 중 79 통과 / 672 테스트 전부 통과**. 실패 5파일은 §0의 기존 `raw*` 수집 실패 |
| 집중 Vitest(마테·패널·정책) | 10파일 68테스트 통과 |
| `npm run build` | 성공 |
| `npm run build:beta` | 성공 (`dist-beta/models/u2netp.onnx` 포함 확인) |
| ORT-web(WASM) 실제 로드 | `u2netp.onnx` 세션 생성 959 ms / 추론 3,567 ms (Node 22, 2 vCPU, 1스레드, ORT-web 1.31.1) — 그래프·EP 호환 확인 |
| 실기기 iOS | **UNVERIFIED** |

---

## 8. 실기기 iOS UAT Gate (필수 5항목)

각 항목을 아이폰(iOS Chrome 또는 설치된 beta PWA)에서 **새 탭으로 시작**해 확인한다. 실패 시 §9의 로그(콘솔 `[Subject matte]`)를 그대로 캡처한다.

| # | 항목 | 기대 |
| --- | --- | --- |
| G1 | 초기 로딩 UI 응답 | 첫 `Auto subject` 클릭 후 진행 문구가 `Downloading model x% (a / b MB)` → `Verifying` → `Preparing session` 로 갱신되고, 그 동안 화면을 스크롤·탭할 수 있다(프리징 없음). `Diagnostics` 에 download/verify/session ms 가 남는다 |
| G2 | 무새로고침 5회 연속 실행 | 같은 사진에서 `Regenerate` 5회: 매회 알파가 갱신되고, 2회차부터 `Diagnostics` 의 `Session build` 가 0 ms + `session reused` 로 표시. **탭이 죽지 않는다** |
| G3 | 서로 다른 사진 3장 연속 | 사진 A → B → C 로 전환하며 각 1회 실행. 전환 시 `Releasing session` 로그 1회, 이후 각 실행 성공. 크래시 없음 |
| G4 | 누끼 교정·PSF 후 재추론 | Add/Remove 브러시로 알파를 고친 뒤(`refine` 경로) `Regenerate` 실행 → 교정이 초기화된 새 알파가 나오고 뷰포트 블러가 정상 갱신 |
| G5 | 무프리징 / 무크래시 | 위 전 과정에서 흰 화면·탭 종료·`Failed` 없이 유지. 10분 이상 방치 후 다시 실행해도 성공(유휴 120초 해제 후 재빌드 경로) |

보조 확인(권장): 비행기 모드에서 첫 실행 → `Model download failed` 안내만 뜨고 사진은 유지. 캐시 후 오프라인 재실행은 성공.

---

## 9. 실패 시 수집할 증거

1. 콘솔의 `[Subject matte] session ready` / `[Subject matte] run` / `[Subject matte] releasing session` 줄(JSON)
2. 패널 `Diagnostics` 표 스크린샷(모델 id · provider · 단계별 ms)
3. Safari 개발자 → 메모리 그래프(가능하면) 또는 크래시 시각과 마지막 단계 라벨

특히 **2회차 실행 시점의 `session reused` 여부**가 핵심이다. `false` 로 찍히면 세션이 어딘가에서 해제된 것이므로, 해제 트리거(유휴 타이머 · 사진 전환 · Clear)를 로그로 좁힌다.

---

## 10. 남은 위험 / 후속

- **iOS 실기기 미검증**: 이 문서의 모든 판정은 코드·호스트 근거다. UAT Gate 전에는 완료 아님.
- **WASM 1스레드 속도**: 실기기에서 1스레드 320² 추론이 2~4초대로 느리면, (a) 격자 256 축소, (b) 스레드 사용을 위한 COOP/COEP 배포 검토, (c) 데스크톱 우선 안내가 후보. 현재 측정 없음.
- **메모리 점유**: 유휴 120초에도 해제되지 않는 경로(예: 화면 꺼짐)에서 iOS 가 백그라운드 탭을 정리할 수 있다. 필요하면 `pagehide`/`visibilitychange` 해제를 추가한다.
- **데스크톱 회귀**: 정책·프리웜·512 체인은 유지했고 기존 테스트가 통과한다. 다만 데스크톱 결과 캐시 키가 실제 fp32 세션과 어긋날 수 있어(어댑터 f16 미지원 시) 첫 재실행 1회는 캐시 미스가 날 수 있다 — 동작 손실은 없다.
