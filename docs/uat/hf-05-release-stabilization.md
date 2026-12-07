# WO-HF-05 — Release Stabilization (FIX-01 ~ FIX-05) · UAT

- 브랜치: `feature/hf-04-hybrid-local-masking` (기준선 `4d538da9a5a5f800e7664f1d68ea2c6aa7d2c2da`)
- `main`·`beta` 병합·배포 없음. 이 문서의 수치는 원격 push 후 STOP 상태의 로컬 커밋에서 측정했습니다.
- 사진: 인물 `docs/uat/hf-04/assets/case-a-01-original.png`, 호수·보트 `docs/uat/hf-04/assets/case-b-01-original.png`, 건물 `docs/uat/hf-03/assets/uat-real/case-a-building-vertical/01-original.png`(Wikimedia Commons *Hotel Henri*, CC BY-SA 4.0). 합성·목업 없음.
- 측정 원본: [`assets/measurements.json`](./hf-05/assets/measurements.json). 스크린샷: `/workspace/downloads/agpilot0007-hf05/`.
- 실행: `LD_LIBRARY_PATH=/workspace/.libs node tools/qa/hf05-uat.mjs --out docs/uat/hf-05/assets --shots /workspace/downloads/agpilot0007-hf05` (`--only 1,3`로 케이스 선택).
- 환경: Linux 컨테이너, Chromium headless(SwiftShader, GPU 없음), `RLIMIT_DATA=2 GiB`, Pixel 7 UA/포인터. 모델은 저장소의 `public/models/`·`public/ort/1.31.1/` 그대로이며 서버 전송은 없습니다.

## 1. 무엇을 고쳤나

| FIX | 결함(기준선) | 교정 |
| --- | --- | --- |
| FIX-01 Lens Blur Closure | 렌더러가 깊이 텍스처를 `plan.alpha?.data ?? plan.depth`로만 캐시했습니다. Subject/Depth 모두 같은 matte를 들고 있어 **모드를 바꿔도 이전 모드의 텍스처를 그대로 사용**했습니다(Depth Focus 슬라이더가 화면에 반영되지 않음, A/B 기준선 Δ0). | `lensDepthUploadKey`(크기+모드+alpha/field)와 `shouldUploadLensDepth`를 도입. Depth 모드는 plan마다 CoC 필드를, Subject 모드는 같은 matte면 슬라이더 드래그에서 재업로드하지 않습니다. 모드별 편집 데이터(깊이 초점 vs 피사체 밴드)가 서로의 plan에 영향을 주지 않는 것을 단위 검사로 고정했습니다. |
| FIX-02 Unified Model Residency | 상주 정책이 matte·depth 두 모델만 알고 있었고, **해제가 실패해도 그대로 다음 모델을 로드**했습니다. ack는 세션이 살아 있는 동안에도 `released`로 와서 “해제 완료 후 로드”가 아니었습니다. Semantic은 정책 밖이었습니다. | 세 소유자(`matte`/`depth`/`semantic`)를 한 coordinator에 등록. claim은 순차·직렬화되고 **해제 실패 시 `ok:false`로 로드 거부**. 워커는 추론/정련이 세션을 떠난 뒤에만 ack하고, residency 해제에서는 워커 스레드까지 종료해 ORT 모듈/아레나를 반납합니다. matte·depth·semantic 캐시는 그대로 재사용합니다. |
| FIX-03 Semantic Worker Reliability | `onmessage`가 메시지마다 async IIFE를 띄워 **같은 세션에 두 추론이 동시에** 들어갈 수 있었습니다. release가 진행 중 추론을 기다리지 않았고, cancel 후 대기 슬롯/중복 추론 정리가 없었습니다. | job 큐 체인으로 직렬화, 사진+격자 키당 1 in-flight + latest-wins 1슬롯, 수락된 답이 있으면 중복 추론 폐기, cancel/사진 전환 시 epoch로 이전 답 폐기, release는 추론 종료 후 ack(30초 무응답 시 terminate), class map은 사진별 캐시 유지. |
| FIX-04 Export Readiness Gate | pending/failed 마스크가 Export에서 **조용히 빠진 PNG**가 되었습니다. | `maskExportGate`가 pending은 최대 45초 대기, failed/matte 없음은 레이어 이름·이유와 함께 차단. Export 다이얼로그에 `Waiting for mask analysis...` 단계 추가. |
| FIX-05 Release UAT | — | 아래 1~7 시나리오를 실제 제품 UI·모델·Export 다이얼로그로 측정. |

## 2. UAT 1~7 실측

### 1) Subject → Depth → Subject 전환

| 항목 | 값 |
| --- | --- |
| Subject matte | `u2netp-320-fp32-compat` · WASM · 1.50 s · 대기 9.46 s(모델 최초 로드 포함) |
| Depth map | `depth-anything-v2-small-q4f16` · 392 grid · 3.73 s · 대기 9.42 s |
| Subject vs Depth 프리뷰 | 평균 Δ **6.92**, 최대 239.67, 변화 화소 **59.0 %** |
| Depth → Subject 복귀 vs 최초 Subject | 평균 Δ **0**, 최대 0 (동일 프레임) |
| Depth Focus 슬라이더(Auto → 0.85) | 평균 Δ **5.31**, 최대 165.33, 변화 화소 **49.6 %** |
| 복귀 후 세션 | matte `hasSession=false`, depth `hasSession=false` (alpha·field는 캐시) |

**A/B 근거(Red→Green)**: 같은 스크립트를 FIX-01 이전 키(`크기 + matte`)로 되돌리면 Depth Focus 슬라이더의 화면 변화가 **평균 Δ0 / 최대 0**입니다(기준선 실행 기록: `assets-baseline/measurements.json`). 수정 후 Δ5.31. 두 실행 모두 Subject→Depth 전환 자체는 그림이 바뀌지만(Δ6.92 vs 12.99), 초점 슬라이더가 반영되는지는 수정본에서만 참입니다.

### 2) Lens Blur 브러시 실시간 보정

| 항목 | 값 |
| --- | --- |
| 엔진 정련 1회(직접 호출) | **73 ms** (refine 70 ms, 683×1024) |
| 스트로크 release → 정련된 alpha가 store에 반영 | **1,418 ms** |
| 같은 alpha가 캔버스에 보임 | **1,489 ms** (스크린샷 폴링, 소프트웨어 GL) |
| 브러시 전후 프리뷰 | 평균 Δ 5.63, 최대 194.67, 변화 화소 15.5 % |
| 모델 재추론 | **없음** (`inferMs` 불변, matte version 1→2) |
| Undo 후 최초 프리뷰와 비교 | 평균 Δ 0.55, 변화 화소 1.5 % (경계 재정련 차이) |

정련은 워커에서 실행되어 UI 스레드를 막지 않는 것을 확인했습니다. 1.4 s는 소프트웨어 래스터라이저에서 guide `createImageBitmap`·프리뷰 재계획·캔버스 캡처가 겹친 값이며, 하드웨어 GPU 실기기 수치는 `PO UAT`입니다(아래 §4).

### 3) Subject → Depth → Semantic → Subject 모델 전환

| 단계 | residency holders | 비고 |
| --- | --- | --- |
| Auto subject 완료 | `matte` | |
| Depth 분석 완료 | `depth` | matte 세션 해제 후 depth 로드 |
| Semantic(Building) 완료 | `semantic` | depth 해제 후 24 MB 그래프 로드, 8.50 s |
| Subject 복귀 | `semantic` | 새 모델을 올리지 않으므로 semantic 유지 |
| Regenerate(Subject) | `matte` | semantic `released` ack 11.8 ms → 워커 terminate → matte 재빌드 9.63 s |
| 전 구간 샘플 | **maxHolders 1**, `multiResident=false` | depth 로드 86샘플, 전환 39샘플 |

컨테이너 2 GiB 한도에서 세 모델을 한 렌더러에 연속 로드하려면 **residency 해제 시 워커 종료**가 필요했습니다. 종료를 넣기 전에는 Semantic 로드에서 탭이 죽었고(`Target crashed`), 넣은 뒤 같은 시나리오가 통과했습니다. 이는 FIX-02의 “해제 완료 후 다음 모델” 규칙을 실제 메모리 회수까지 확장한 결과입니다.

### 4) Semantic / Object Masking 반복 생성·삭제

| 항목 | 값 |
| --- | --- |
| Semantic 1회차(모델 추론) | 3.99 s |
| Semantic 2회차(같은 사진 재생성) | **3 ms** — class map 캐시 적중, 추가 추론 0 |
| Object cut (사각형 + GrabCut) | 2.22 s |
| 생성→삭제 반복 | 레이어 수 1 → 0 (각 회차) |
| 텍스처/알파 카운터 | alphaCompiles 8, textureUploads 0, textureReleases 0, objectSolves 2 |
| JS heap | 23.7 MB → 44.1 MB (semantic maps·워커 포함) |

### 5) Guided Upright + Lens Blur + Semantic Masking 복합 Export (실제 Export 다이얼로그)

| 항목 | 값 |
| --- | --- |
| Guided Upright | crop `x 0.0200 / y 0.0446 / w 0.9519` |
| Export 다이얼로그 | **773×515**, 30,863 B, 대기 4.45 s (준비 단계 포함) |
| 프리뷰 해상도(1024×682) Export vs 전체 Export | 평균 Δ **0.70**, 최대 122.33 (crop 경계 한 줄) |
| 캔버스 스크린샷 vs Export | 평균 Δ 12.76 — CSS 축소·배율 차이를 포함한 값이라 정합성 판정에는 위 수치를 사용 |

결과 PNG: `docs/uat/hf-05/assets/case5-composite-export.png` — Guided Upright 크롭 + Subject Lens Blur + Sky Exposure +0.45가 한 장에 적용되었습니다.

### 6) Building 실사진 검증 (Sky 제외, Building만)

| 항목 | 값 |
| --- | --- |
| Semantic(Building, Sky 해제) | 9.36 s, 피복 **87.9 %** — 하늘·다른 클래스 제외 |
| Export | 504×756, 126,616 B |
| Export 준비 게이트 | `Waiting for mask analysis...` **관측됨**, 대기 **2.85 s** 후 완료 |
| 마스크 On/Off Export | 평균 Δ **15.34**, 최대 67 |

B&W 마스크(`hf05-11-building-alpha.png`)에서 하늘은 검정, 건물 파사드만 흰색으로 남습니다. 창틀의 어두운 점들은 50 % confidence에서 ADE20K building 클래스가 창을 비운 실제 모델 출력입니다(합성·보정 없음).

### 7) 모바일 390×844 메모리·응답성

| 항목 | 값 |
| --- | --- |
| 기기 | Pixel 7 프로파일, 390×844, DPR 2 |
| matte | `u2netp-320-fp32-compat` · WASM · 4.4 MiB 경량 모델, WebGPU 불필요 |
| depth | `depth-anything-v2-small-q4f16` · 392 grid |
| Depth Focus 드래그 중 rAF 간격 | 중앙값 **16.7 ms**, p95 1,399.9 ms, 최대 1,533.3 ms (83샘플) |
| JS heap | 46.8 MB → 49.0 MB(+2.1 MB), 3회 생성/삭제 후 68.9 MB |
| 터치 타깃(px) | matte 79×44, Subject 55×44, Depth 47×44, Local masks 80×44, Remove 59×44, Export 88×44 |
| 가로 넘침 | 없음 |
| 반복 생성/삭제 | 3회 23.8 s, 최종 레이어 0 |

p95 1.4 s는 소프트웨어 GL에서 Depth Focus 첫 재계획(392→프리뷰 리샘플 + CoC 64탭)에 걸린 값입니다. 중앙값은 60 fps(16.7 ms)이고 UI 스레드가 추론에 잡히지는 않았습니다. 실기기 GPU 응답성은 `PO UAT` 항목입니다.

## 3. 라이선스·배포 조건

| 항목 | 결과 |
| --- | --- |
| 모델 | BiRefNet_lite 512(MIT), Depth Anything V2 Small(Apache-2.0), PP-MobileSeg-Base ADE20K(Apache-2.0), U2-Netp(Apache-2.0) — `THIRD_PARTY_NOTICES.md` §5·6a·7에 출처·SHA-256·바이트 고지 |
| 모델 파일 검증 | `public/models/` 4개 파일의 SHA-256이 고지값과 일치(BiRefNet `cdcc278a…`, Depth q4f16 `eca72971…`, PP-MobileSeg `7ce5e6dd…`, U2-Netp `309c8469…`) |
| 런타임 | onnxruntime-web 1.31.1(MIT) 동봉, `public/ort/1.31.1/LICENSE` 포함 |
| npm 런타임 | react/react-dom(MIT), zustand(MIT), exifr(MIT), idb-keyval(Apache-2.0), lucide-react(ISC), flashraw(MIT OR Apache-2.0), mediabunny(MPL-2.0, 파일 단위 copyleft·무수정), onnxruntime-web(MIT) — GPL/AGPL/LGPL 없음 |
| 클래스 이름 | ADE20K `objectInfo150.txt`(BSD-3-Clause) 인덱스만 사용 |
| 배포 조건 | 정적 GitHub Pages, 브라우저 내 추론만. 이번 변경으로 새 의존성·모델·네트워크 전송 없음. `LICENSE_AUDIT.md`에 2026-12-07 최종 확인 절 추가 |

## 4. 미검증 (PO UAT)

1. **iOS Safari / Android Chrome 실기기** — matte·depth·semantic 3모델 전환, 브러시 정련 체감, Export 다이얼로그 대기/차단, 백그라운드 복귀 후 재개. 이 컨테이너는 headless Chromium(SwiftShader)과 2 GiB 한도라 실기기 GPU·메모리 거동을 대신하지 못합니다.
2. **WebGPU 경로** — 데스크톱 BiRefNet 512/1024 WebGPU 세션은 이 호스트에 어댑터가 없어 실행되지 않았습니다(측정은 전부 WASM 폴백).
3. **Depth 품질 티어(fp16 49.6 MB)** — 저장소에 커밋되지 않아 기본 q4f16만 측정했습니다.
4. **6000 px 초과 타일 Export 이음매** — 이번 범위에서 다시 확인하지 않았습니다(HF-03.1 기록 유지).
5. 3모델을 한 탭에서 연속 사용할 때의 실기기 피크 메모리 — 워커 종료 정책의 실제 효과는 PO UAT에서 확인해야 합니다.

## 5. 검증 명령과 결과

- `npx tsc --noEmit` — 통과
- `npx vitest run` — 106 파일 / **969 통과**, 2 skip, RAW 5파일은 기존 Vite 캐시 환경 이슈(`Denied ID … flashraw_simd.wasm?url`)로 수집 실패(이번 변경과 무관, HF-04 기록과 동일)
- `npm run build` — **성공** (26.36 s, PWA precache 58 entries, `NODE_OPTIONS=--max-old-space-size=1400 --max-semi-space-size=64`)
- 신규 검사: `tests/semantic-worker-reliability.test.ts`(8), `tests/lens-depth-cache.test.ts`(8), `tests/mask-export-gate.test.ts`(8), `tests/model-residency` 확장 3건(depth-runner), `tests/depth-runner.test.ts`(11)
- UAT: 위 §2의 `tools/qa/hf05-uat.mjs` 7케이스, 오류 0
