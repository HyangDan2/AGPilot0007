# P0.2 — 초기 로딩 프리징 (AGPilot0007 / Film Studio)

- 브랜치: `feature/hf-01-2-model-upgrade` → `beta` (main 불변)
- 증상(사용자 보고): **"초기 로딩 때만 프리징이 걸려서 리프레쉬를 해야 하네"** — P0.1 반복 추론 크래시(G2~G5)는 통과, 최초 진입/초기 로딩 프리징만 남음
- 판정: **원인 확정·수정 완료. 배포(readme) 후 라이브 beta에서 재현/해소 확인.** 실기기 iPhone Safari는 §5에서 확인.

---

## 0. 검증 경계

| 항목 | 값 |
| --- | --- |
| 호스트 | Linux 컨테이너, Node v22.14.0 |
| 실행 가능 | `tsc --noEmit`, Vitest 85파일(680 테스트), `npm run build:beta` |
| 브라우저 | 워크스페이스 원격 Chrome(Windows)으로 **라이브 beta 실측**. 컨테이너 로컬 브라우저는 시스템 라이브러리(libnspr4/GTK/GStreamer) 부재, WebKit(iOS 엔진) 실행 불가 |
| 불가 | 실기기 iPhone — `UNVERIFIED`. iOS WebKit은 §2의 교착이 더 잘 걸리는 엔진이며, 이번 수정은 그 경로를 아예 없앤다 |

---

## 1. 재현 (수정 전 라이브 `dd05992`)

| # | 조작 | 결과 |
| --- | --- | --- |
| A | 새 프로필(등록된 SW 없음)로 `https://hyangdan2.github.io/AGPilot0007/beta/` 최초 접속 | 홈 화면은 그려진 뒤 **탭 제목이 `Loading https://hyangdan2.github.io/AGPilot0007/beta/`로 바뀌고 문서가 응답 불능**(3초 스냅샷 타임아웃, 20초 대기 후에도 동일). 사용자가 보는 "프리징" |
| B | 같은 탭에서 **새로고침** | 0.1초 만에 정상 로드. 이후 반복 접속도 정상 |
| C | 같은 호스트의 `https://hyangdan2.github.io/AGPilot0007/`(main 배포) 최초 접속 | **프리징 없음** — root SW는 최초 설치되어도 beta 경로만 navigate하므로 root 창은 건드리지 않는다 |

A/B/C가 곧 원인 규명이다: **코드상 메인스레드 블로커라면 새로고침 뒤에도 똑같이 걸린다.** 프리징은 "SW가 새로 설치/활성화되는 로드"에서만 발생하고, 활성화가 끝난 뒤의 로드는 정상이다 → 원인은 SW 활성화 경로.

---

## 2. 원인 (코드 위치·메커니즘)

**`public/sw-beta-handover.js`의 activate 핸들러**가 창을 직접 navigate했다.

```js
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) client.postMessage({ type: 'AGPILOT0007_SW_ACTIVATED' });
    for (const client of windows) await client.navigate(client.url);   // ← 교착
  })());
});
```

- activate 이벤트 안에서 시작한 `client.navigate()`의 **내비게이션 요청은 이 워커가 활성화를 마칠 때까지 처리되지 않는다.**
- 그런데 이 핸들러는 `event.waitUntil()`로 **그 내비게이션이 끝나기를 기다린다.** 서로를 기다리는 교착이 되어 문서는 영원히 `Loading` 상태로 남는다(사용자에게는 프리징, 강제 새로고침만이 탈출구).
- 새로고침이 통하는 이유: 그 시점엔 워커가 이미 active라 activate 이벤트가 다시 발생하지 않는다.
- 발생 시점: **최초 설치**(첫 방문, 캐시/사이트 데이터 삭제, 새 기기)와 **배포 후 첫 로드**(새 revision → skipWaiting → activate). 즉 "초기 로딩 때만"이라는 보고와 정확히 일치한다.
- beta 전용 코드다(`vite.config.ts`의 `isBeta ? { importScripts: ['sw-beta-handover.js'] } : {}`). root(main) 배포에는 이 스크립트가 없어 C 실험이 통과했다.
- 부수 효과: `registerType: 'autoUpdate'`가 넣는 `skipWaiting()`+`clientsClaim()` 때문에 activate는 페이지가 살아 있는 동안 곧바로 일어난다. 그래서 페이지가 다 그려진 뒤에 프리징이 시작된다(A 실험의 관찰과 일치).

### 전수 점검 — 배제한 후보

| 후보 | 확인 | 판정 |
| --- | --- | --- |
| Workbox precache에 `u2netp.onnx`(4.6MB)·`.wasm`(24MB) 포함 | 배포본 `sw.js` precache 55항목 전수 확인 — `.onnx`/`.wasm` **0건**, `models/**`는 `globIgnores` | 배제 |
| 최초 ORT WASM 컴파일/캐시 미스 | `auto subject` 클릭 전에는 워커 생성·가중치 fetch 없음(`matteClient.prewarm()`이 모바일에서 즉시 거부, `LensBlurPanel` idle prewarm은 `shouldPrewarmMatte()`가 false). 메인 청크에 `InferenceSession` **없음**(워커 전용) | 배제 |
| 부팅 시 `navigator.gpu.requestAdapter()` | 호출 지점은 `LensBlurPanel`(패널 오픈 시)과 `matte.worker`뿐. 부트 경로에 없음 | 배제 |
| 부팅 동기 작업(LUT 파싱·세션 복구·WebGL 셰이더 컴파일) | 부트 청크는 활성 필름 LUT 1개(~220KB)만 비동기 로드. C 실험(root 앱, 동일 부트 코드)이 최초 접속에 프리징 없음 → **부트 코드는 원인이 아님** | 배제 |
| precache 첫 설치 대역폭 | 총 12.4MiB(LUT 11종·샘플·아이콘). SW 스레드에서 진행, 메인스레드 정지 없음. 로딩이 느릴 수는 있으나 "응답 불능"은 아님 | 배제 |

---

## 3. 수정 내역

| 파일 | 변경 |
| --- | --- |
| `public/sw-beta-handover.js` | **`client.navigate()` 루프 제거.** activate에서는 열린 창에 `AGPILOT0007_SW_ACTIVATED` 메시지만 보낸다(즉시 resolve, 교착 없음). 왜 navigate를 다시 넣으면 안 되는지 주석으로 고정 |
| `src/pwa.ts` | 리로드를 **문서 자신이** 수행하도록 변경. `serviceWorker.ready`(새 워커 active 확인)를 기다린 뒤 50ms 뒤 `location.reload()` — 활성화 중인 워커에 내비게이션을 넘기지 않는다. `ready`가 3초 내 안 끝나면 그래도 리로드(무한 대기 방지). 최초 설치(`hadController === false`)는 종전대로 리로드하지 않음. 세션당 1회 가드 유지 |
| `tests/pwa-sw-handover.test.ts` | 신규 8 테스트: 최초 설치 무리로드, 활성화 후 1회 리로드, message+controllerchange 병합, 무관 메시지 무시, 세션 가드, `ready` 미해결 시 3초 후 리로드, **SW 스크립트에 `.navigate(`·`location.reload` 부재 소스 가드** |
| `docs/qa/p02-initial-load-freeze/README.md` | 본 문서 |

배포 산출물 확인: `dist-beta/sw.js`에 `navigate(` **0건**, `skipWaiting`/`clientsClaim` 각 1건, precache 55항목(12.4MiB) 종전과 동일.

---

## 4. 검증 결과

| 항목 | 결과 |
| --- | --- |
| `npx tsc --noEmit` | 통과 (exit 0) |
| 집중 Vitest (`pwa-sw-handover`, `device-profile`, `matte-mobile-policy`, `lens-panel-mobile-prewarm`, `maskBridge`) | 5파일 33테스트 전부 통과 |
| 전체 Vitest | 85파일 중 80 통과 / 680테스트 통과. 실패 5파일은 `raw*.test.ts`의 **기존 환경 실패**(`node_modules` 심볼릭 링크 → Vite fs deny, P0/P0.1 문서에 이미 기록된 것과 동일) |
| `npm run build:beta` | 통과 (21.75s, precache 55 entries) |
| 라이브 beta (수정 배포 `9298a86` 후) | §4.1 참조 — 최초 설치·배포 갱신 두 경로 모두 프리징 없음 |

### 4.1 라이브 대조 (원격 Chrome, 같은 URL·같은 조건)

| 경로 | 수정 전 `dd05992` | 수정 후 `9298a86` |
| --- | --- | --- |
| 최초 설치(등록 SW 없음) | 홈은 그려진 뒤 탭이 `Loading …`으로 바뀌고 **20초+ 무응답**, 새로고침해야 복구 | 문서 로드 **0.56초**, 워커가 활성화되어도 **리로드 없음**(`navigationType: navigate`), 17초 뒤에도 응답 정상 |
| 배포 갱신(구 빌드 페이지가 열려 있음) | 같은 교착으로 정지 | 새 워커 활성화 → 페이지가 **스스로 1회 리로드**(`navigationType: reload`) → 새 빌드(`index-CigFZOcB.js`)로 전환, 프리징 없음 |
| 앱 기능 | — | 샘플 사진 로드 → 에디터·필름 패널·조정 패널 정상, 메뉴 표시 빌드 `9298a86-beta` |

---

## 5. 실기기 iOS 재확인 포인트

1. **사이트 데이터 완전 삭제 상태**로 `https://hyangdan2.github.io/AGPilot0007/beta/` 최초 접속 → 홈 화면이 뜬 뒤 **탭이 Loading으로 멈추지 않고** 그대로 사용 가능해야 한다(최초 설치 경로).
2. 배포 직후 앱을 다시 열어 새 빌드로 **한 번 자동 리로드**된 뒤 정상 동작하는지(업데이트 경로). 리로드는 1회여야 하고 화면이 멈추면 안 된다.
3. 이후 일반 재실행에서는 리로드도 프리징도 없어야 한다.
4. beta 앱 메뉴의 빌드 SHA가 배포 커밋과 일치하는지.

---

## 6. 남은 위험 (범위 밖, 별도 판단 필요)

- `tools/deployment/assemble-pages.mjs`가 **root(main) `sw.js`**에 같은 패턴의 `client.navigate()` 마이그레이션을 주입한다(beta 경로 창만 대상). root SW는 production 배포로 내용이 바뀔 때만 activate하므로 지금의 beta 프리징과는 무관하고, main 소스는 불변이다. 다만 **다음 production 배포 시 beta 탭을 열어 둔 사용자는 같은 교착을 겪을 수 있다.** 수정하려면 main 배포 파이프라인(=production 산출물)을 건드리는 별도 작업이어야 해서 이번 범위에서 제외했다.
- Workbox precache 총량 12.4MiB(LUT 11종)는 첫 설치 때 내려간다. 프리징과는 무관하나, 첫 진입 체감 속도를 더 줄이려면 LUT을 `runtimeCaching`으로 돌리는 별도 최적화가 가능하다.
