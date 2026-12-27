# P0 HOTFIX — iOS 브라우저 크래시 (AGPilot0007 / Film Studio)

- 브랜치: `feature/hf-01-2-model-upgrade` → `beta` (main 불변)
- 범위: P0 HOTFIX 8대 안정화 + 크래시 원인 분석. 누끼 모델 체인(`512 FP16 → 512 FP32 → U2-Netp 320`)은 그대로 유지.
- 상태: **코드/단위/통합 테스트 및 1024px·prewarm 차단·리소스 해제 검증 완료, 실기기 iOS Chrome 검증은 UNVERIFIED.**

---

## 0. 이 문서의 검증 경계

| 항목 | 값 |
| --- | --- |
| 호스트 | 2 vCPU 리눅스 컨테이너, Node v22.14.0 |
| 실행 가능 검증 | `tsc --noEmit`, Vitest 81개 파일(649 테스트), `vite build` / `build:beta` |
| 불가 | **실기기 iPhone Chrome** — 이 호스트에는 없는 환경이다. `UNVERIFIED` |
| 불가(환경) | Playwright 브라우저 실행 — 호스트에 `libnspr4`, GTK/GStreamer 등 시스템 라이브러리가 없어 Chromium/WebKit 프로세스가 뜨지 않는다. 브라우저 레벨 스펙(`tests/e2e/ios-crash-hotfix.spec.ts`)은 작성·커밋만 했고 이 호스트에서는 실행 불가 |
| 무관한 기존 실패 | `tests/raw*.test.ts` 5개 파일은 `node_modules` 심볼릭 링크(`/workspace/work-hf01/node_modules`)에 대한 Vite fs deny로 **변경 전과 동일하게** 수집 단계에서 실패한다(이번 변경과 무관) |

즉 아래 “검증됨”은 **코드·단위·통합 테스트**까지이고, 실제 iOS 탭이 크래시하지 않는다는 판정은
PO 실기기 확인으로만 닫힌다(§5 재확인 포인트).

---

## 1. 크래시 원인 분석 (코드상 실제 유발 지점)

iOS의 Chrome·PWA는 모두 WebKit이고, 탭 메모리 상한을 넘으면 **예외 없이 탭을 죽인다**(catch 불가).
아래 지점들이 그 상한을 밀어 올렸다.

| # | 파일 / 함수 | 무슨 일이 일어났나 |
| --- | --- | --- |
| C1 | `src/components/optical/LensBlurPanel.tsx` · idle prewarm effect | 패널이 화면에 들어오면(`IntersectionObserver`, threshold 0.05) `getSubjectMatteRunner().prewarm()`을 호출했다. 모바일은 “조정” 시트를 열면 이 패널이 즉시 뷰포트에 들어오므로, **사용자가 아무 버튼도 누르지 않았는데** 94–183 MiB ONNX 가중치 다운로드 + ONNX Runtime 모듈 + WebGPU 세션 생성 + 512² 워밍업 추론이 시작됐다. |
| C2 | `src/engine/optical/matte.worker.ts` · `initialize()` / `ready` | 만든 세션을 워커 수명 내내 `ready`에 붙들어 두고, `dispose` 메시지가 오지 않으면 해제하지 않았다. `getSubjectMatteRunner()`가 모듈 싱글턴이라 워커는 앱이 끝날 때까지 살아 있었다. |
| C3 | `src/engine/optical/matteInference.ts` · `runMatte()` | `new ort.Tensor(...)` 입력 텐서와 `session.run()` 출력 텐서를 **한 번도 `dispose()`하지 않았다**. 추론·재시도·워밍업마다 GPU/WASM 할당이 쌓였다. `importOrt()`의 blob URL 2개도 revoke되지 않았다. |
| C4 | `src/engine/image/decoder.ts` · `decodeImageFile()` | 프리뷰를 **무조건 2048px**로 만들고, 원본 `<img>`(48MP JPEG ≈ 130 MB 디코드)도 세션 내내 유지했다. 프리뷰 2048² RGBA(16 MB) + 원본 디코드 + (C1의)모델이 동시에 존재했다. |
| C5 | `src/engine/raw/rawPreview.ts` · `openRawForEditing()` | RAW 프리뷰도 기본 상한이 2048px로 고정이었다. |
| C6 | `src/components/Viewport.tsx` · `resolveLensStage()` | 캐시 비교가 `alpha` **래퍼 객체**(매 호출 새로 생성)의 동일성이라 절대 hit하지 않았다. 그래서 프레임마다 `planLensBlur()`가 다시 돌며 캔버스 크기의 `Float32Array`(깊이 필드)를 새로 할당했고, 렌더러는 plan 객체가 바뀌었으니 R32F 깊이 텍스처를 매번 다시 업로드했다. |
| C7 | `src/engine/renderer/webglRenderer.ts` · `applyLensPass()` / `applyBackgroundPlate()` | PSF·깊이·알파 텍스처와 플레이트 FBO 2개를 만들고, 렌즈 스테이지가 꺼져도(마스크 삭제, 블러 off, 사진 전환) **반환하지 않았다**. 행 뒤집기에 쓰는 `new Float32Array`/`new Uint8Array`(캔버스 크기)도 매 업로드마다 새로 만들었다. |
| C8 | `src/engine/renderer/webglRenderer.ts` · `render()` 전체 | 렌즈 패스 실패(셰이더/float 텍스처/용량)나 디테일 타깃 할당 실패가 프레임 전체를 예외로 만들었다 → 뷰포트가 `WebGL render error. Please reload.`로 멈췄다. |
| C9 | `src/components/Viewport.tsx` · 렌더 예약 | rAF 1회 코얼레싱은 있었지만, “최신 요청만 유지” 보장과 프레임 실행 중 변경 처리(1회 후속 프레임)가 명시적으로 없었고, 슬라이더 이벤트마다 C6의 재계획·재업로드가 붙었다. |

---

## 2. 8대 안정화 항목별 구현

전 항목이 `src/engine/platform/deviceProfile.ts`(신규, 기기 정책 단일 출처)를 읽는다.

```ts
export const MOBILE_PREVIEW_MAX_EDGE = 1024;
export const DESKTOP_PREVIEW_MAX_EDGE = 2048;
resolveDeviceProfile({ userAgent, maxTouchPoints, coarsePointer }) // 모바일 판정
previewMaxEdge()        // 1024 / 2048
shouldPrewarmMatte()    // 모바일 false
clampPreviewSize(w, h, maxEdge)
```

| # | 요구사항 | 수정 파일 / 구현 |
| --- | --- | --- |
| 1 | 모바일 진입 시 자동 prewarm 금지 | `LensBlurPanel.tsx`: idle prewarm effect의 첫 줄에서 `if (!shouldPrewarmMatte({ mobile })) return;`. 모바일에서는 가중치 fetch·세션 생성·워밍업 **모두** 실행되지 않는다(어댑터 probe만 수행, 모델 자원 없음). 2차 방어로 `matteClient.ts`의 `prewarm()`이 모바일에서 `MatteRunError`로 즉시 거부하며 워커를 만들지 않는다. |
| 2 | Auto subject 클릭 시에만 Lazy Loading | 모바일은 `runAutoSubject()`가 유일한 진입점: 클릭 → `segment()` → 워커가 `initialize()`에서 처음 가중치/세션을 만든다(체인 유지). 데스크톱은 기존 WO-HF-01의 idle warm을 유지(크래시 무관, 첫 클릭 체감용) — 정책 상수 하나로 전 기기 클릭-온리로 바꿀 수 있다. 모바일 상태 문구도 `Loads on Auto subject`로 바뀌어 가짜 “준비됨”을 표시하지 않는다. |
| 3 | 추론 종료 후 리소스 해제 | `matteInference.ts`: `disposeTensor()` 도입 — 입력/출력 텐서를 성공·실패 모두 `finally`에서 `dispose()`. `importOrt()`는 모듈 평가 후 blob URL을 revoke. `matte.worker.ts`: `releaseReady()`가 `session.release()` 후 `ready`/`initPromise`를 비우고(가중치는 Cache Storage에 남아 재실행 가능), `run`에 `releaseAfterRun`이 오면 결과 전송 직후 세션을 해제. `matteClient.ts`: 모바일은 run 종료(성공/실패) 시 `releaseIdle()`로 워커 자체를 종료 → ONNX 런타임·WebGPU device·WASM 힙까지 회수. |
| 4 | 모바일 Preview 최대 1024px | `decoder.ts`: `clampPreviewSize(..., previewMaxEdge())`로 프리뷰 생성, 모바일에서는 프리뷰를 그린 뒤 원본 `<img>` 디코드를 해제하고 `resolveOriginal`로 내보내기 시점에 재디코드(`originalElement`는 프리뷰 캔버스, RAW와 동일 계약). `rawPreview.ts`: RAW 프리뷰 기본 상한도 기기 정책값. `Viewport.tsx`: 초기 캔버스 크기와 렌더 루프 타깃을 `clampPreviewSize`로 상한. |
| 5 | PSF 중간 텍스처 재사용·누수 제거 | `webglRenderer.ts`: ① `releaseLensResources()` 신설 — 렌즈 스테이지가 inert면(프레임마다) 소스 타깃·플레이트 FBO 2개·PSF/깊이/알파 텍스처를 `dispose()/deleteTexture`하고 업로드 캐시를 비운다. ② 깊이 텍스처는 `(matte 버퍼 동일성, 프레임 크기)` 키로만 업로드 — 슬라이더 조작으로는 재업로드 0회. ③ 행 뒤집기용 스크래치(`scratchFloat`/`scratchBytes`) 재사용. ④ `destroy()`에도 신규 필드 정리. |
| 6 | 슬라이더 중복 렌더 방지 | `src/engine/pipeline/previewRenderScheduler.ts` 신규 — 프레임은 **최대 1개 예약**, 예약 중 요청은 병합(최신 상태가 그려짐), 프레임 실행 중 요청은 **1회 후속 프레임**만, `cancel()` 지원. `Viewport.tsx`가 기존 rAF 보일러플레이트 대신 사용. 추가로 `resolveLensStage` 캐시 키를 matte 버퍼 동일성으로 고쳐 프레임별 재계획을 제거하고, `planLensBlur(..., { depthBuffer })`로 깊이 버퍼를 재사용한다(`lensBlur.ts`). |
| 7 | Export만 원본 해상도 | Export 경로는 변경하지 않았다: `imageExporter.prepareExportImage()`가 `resolveDecodedImageOriginal(image)` + `image.originalWidth/Height`로 원본 파이프라인을 탄다. 모바일에서 유일하게 달라진 점은 그 원본이 **내보내기 시점에 재디코드**된다는 것(프리뷰 해제 때문)이며, 디코드 결과는 export 캔버스 생성 후 GC 대상이다. 프리뷰 상한(1024)은 export 크기에 영향을 주지 않는다. |
| 8 | 실패 시 원본 Preview 안전 복구 | `webglRenderer.ts`: ① 중간 장면 타깃 할당 실패 → 렌즈 스테이지만 끄고 그레이딩 프레임을 계속 그린다. ② 렌즈 패스 예외 → `releaseLensResources()` 후 메인 프로그램으로 프레임 재드로우(사진 유지), `lensFailures/lensFailureText`로 보고. ③ 디테일(float) 타깃 실패 → 세션 동안 디테일 패스만 끄고 계속. `Viewport.tsx`: `resolveLensStageSafely()`가 plan 예외를 잡아 블러를 끄고, 렌더러의 실패 카운터가 증가하면 `data-testid="lens-stage-error"` 안내를 띄운다(사진은 그대로 보임). 매팅 실패는 기존처럼 `matteFailure` 상태 + 이전 알파(또는 없음) 유지 → 블러가 조용히 비활성 상태로 남는다. |

### 데이터 흐름 요약(모바일)

```
진입/사진 로드 → 프리뷰 1024px 생성, 원본 디코드 해제
   → 조정 시트 열기 → LensBlurPanel 마운트 → WebGPU 어댑터 probe만
   → (모델 0 byte, 워커 0개, 텍스처 0개)
Auto subject 클릭 → worker 생성 → 가중치 fetch → 세션+워밍업 → 추론
   → 알파 반환 → session.release() → worker terminate (메모리 반환)
슬라이더 드래그 → 프레임 1개 예약/최신 상태 → plan 재사용, 깊이 재업로드 0회
블러 off/마스크 삭제 → 렌즈 GPU 자원 즉시 반환
```

---

## 3. 변경 파일

- 신규: `src/engine/platform/deviceProfile.ts`, `src/engine/pipeline/previewRenderScheduler.ts`
- 수정: `src/components/Viewport.tsx`, `src/components/optical/LensBlurPanel.tsx`,
  `src/engine/image/decoder.ts`, `src/engine/raw/rawPreview.ts`,
  `src/engine/optical/lensBlur.ts`, `src/engine/optical/matteInference.ts`,
  `src/engine/optical/matteClient.ts`, `src/engine/optical/matte.worker.ts`,
  `src/engine/optical/matteProtocol.ts`, `src/engine/renderer/webglRenderer.ts`
- 테스트: `tests/device-profile.test.ts`, `tests/preview-render-scheduler.test.ts`,
  `tests/matte-mobile-policy.test.ts`, `tests/matte-tensor-lifecycle.test.ts`,
  `tests/lens-depth-reuse.test.ts`, `tests/lens-panel-mobile-prewarm.test.tsx`,
  `tests/e2e/ios-crash-hotfix.spec.ts` (브라우저 스펙, 이 호스트에서는 실행 불가)
- 기존 E2E 문구 정합: `tests/e2e/lens-matte-app.spec.ts`, `tests/e2e/lens-matte-fallback.spec.ts`
  (모바일에서 `Loads on Auto subject` 상태를 허용)

---

## 4. 검증 결과 (호스트)

| 검증 | 결과 |
| --- | --- |
| `tsc --noEmit` | 통과 |
| `vitest run` (81 파일) | **649 테스트 전부 통과**. 실패 5파일은 변경 전과 동일한 `raw*` 수집 실패(§0 환경) |
| 신규 테스트 | device-profile 6, scheduler 5, mobile policy 5, tensor lifecycle 3, depth reuse 4, panel prewarm 3 = **26** |
| `npm run build` | 성공 (`dist/`, PWA 55 entries) |
| `npm run build:beta` | 성공 (`dist-beta/`) |
| Prewarm 미발생(통합) | `lens-panel-mobile-prewarm.test.tsx`: iPhone UA + WebGPU 어댑터가 있는 조건에서도 `prewarm` 호출 **0**, 상태 문구 `Loads on Auto subject`, Auto subject 클릭 시 `segment(source=previewCanvas, guide=previewCanvas)` 1회 |
| 1024px 상한 | `device-profile.test.ts` (4032×3024 → 1024×768, 역방향 768×1024, 업스케일 없음) |
| 리소스 해제 | `matte-mobile-policy.test.ts` (모바일 run 후 워커 terminate·idle, 실패 시에도 terminate, 데스크톱은 유지), `matte-tensor-lifecycle.test.ts` (성공/실패 모두 입력·출력 텐서 dispose) |
| 텍스처 재사용 | `lens-depth-reuse.test.ts` (aperture 변경 시 동일 버퍼 재사용, 신규 할당과 동일 결과) |
| 슬라이더 코얼레싱 | `preview-render-scheduler.test.ts` (25연타 → 1프레임, 실행 중 요청 → 1회 후속, cancel, 예외 후에도 동작) |
| **실기기 iOS Chrome** | **UNVERIFIED** |
| 브라우저(Chromium/WebKit) 자동 검증 | **이 호스트에서 불가**(시스템 라이브러리 부재). 스펙만 준비됨 |

---

## 5. PO 실기기 재확인 포인트 (iPhone Chrome)

1. 앱 진입 → 48MP급 사진 열기 → 편집 화면 진입: **크래시 없이** 뷰포트 표시.
2. 조정 → Tools → Lens blur 섹션까지 스크롤: 상태가 `Loads on Auto subject`, 개발자 도구 네트워크에
   `models/*.onnx`, `ort/*` 요청 **0건**, 진행 중 메모리 증가 없음.
3. `Auto subject` 클릭: 그때서야 모델 다운로드(≈94–183 MiB, 또는 CPU 폴백 4.4 MiB) → 알파 생성 →
   이후 워커 종료로 메모리 반환. 같은 사진에서 두 번째 클릭은 재다운로드 없이(캐시) 동작.
4. `Aperture` / `Blur amount` 슬라이더 연타: 프리뷰가 끊기지 않고, 손을 떼면 최종 값 1회로 정착.
5. 블러 끄기/마스크 삭제: 화면이 빈 캔버스가 아니라 원본(그레이딩) 프리뷰로 복귀.
6. 의도적 실패(예: 비행기 모드에서 Auto subject): 앱이 죽지 않고 `Failed` + 안내 문구, 사진은 그대로.
7. 내보내기: 결과 해상도가 **원본 크기**(프리뷰 1024 아님)인지 확인.
8. 장시간(10분+) 편집 후에도 탭이 유지되는지 — 세션/워커/텍스처 반환의 최종 확인.

---

## 6. 남긴 것 / 후속 후보

- 데스크톱 idle prewarm은 유지했다(첫 클릭 체감). 전 기기 “클릭 시에만 로드”로 바꾸려면
  `shouldPrewarmMatte()`를 `false`로 고정하면 된다(정책 한 곳).
- 뷰포트 WebGL 컨텍스트는 `preserveDrawingBuffer: true`를 유지했다(탐색기 썸네일·히스토그램이
  캔버스를 나중에 `drawImage`로 읽는다). iOS에서 이 옵션은 백버퍼 복사 비용이 있어, 위 조치 후에도
  메모리가 빠듯하면 다음 후보로 캡처 시점 동기 재렌더 방식 전환을 검토한다(이번 범위 밖, 동작 변경 위험).
- 모바일에서 상세 루페(`Sharpening.tsx`)는 프리뷰(≤1024)를 확대해 보여 준다(원본 디코드를 상시 보관하지
  않기 위한 트레이드오프). 필요하면 루페 전용 `resolveOriginal` 사용으로 바꿀 수 있다.
