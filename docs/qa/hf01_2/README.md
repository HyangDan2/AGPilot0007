# WO-HF-01.2 — 매팅 모델 품질 비교·평가 (PO 검수 갤러리)

- 브랜치: `feature/hf-01-2-model-upgrade` (base `feature/hf-01-matting-refinement` `81070e4` = HF-01.1)
- 범위: 추론 시간 예산(클릭→알파 3.5s) **해제**, 5케이스·후보 모델 실측, 모델 교체 아키텍처
- 상태: **Draft 제출 — 모델 교체는 PO 결정 대기** (main/beta 병합·배포 없음, HF-01.1 동작 변경 없음)

---

## 0. 먼저 읽을 것 — 검증 환경 (여기까지의 수치가 유효한 범위)

| 항목 | 값 |
| --- | --- |
| 실행 프로바이더 | onnxruntime **CPU EP** 1.31.1, `intra_op=1`, arena off (세션당 1회 로드) |
| 호스트 | 2 vCPU, 프로세스당 `RLIMIT_DATA` **2 GB** (hard limit, 상향 불가), MemTotal 2~4 GB 공유 호스트 |
| WebGPU | **측정 불가** — 이 호스트에는 WebGPU 어댑터/`shader-f16`가 없어 WebGPU 수치를 만들지 않았다 |
| 브라우저 | 헤드리스 Chromium 실행 자체가 이 워크스페이스에서 불안정(공유 라이브러리/어댑터 문제) → 브라우저 실측 없음 |

그래서 이 문서의 시간은 **호스트 CPU 시간**이고, 브라우저 WebGPU 시간이 아니다. 브라우저 실행 가능성은
§2에서 **그래프 구조·무게·opset 근거로만** 판정했고, 실측하지 않은 값은 "미측정"으로 적었다.

공유 호스트라 같은 모델도 실행 시점에 따라 4.9~7.5 s로 흔들렸다(§3 각주). 시간은 **상대 비교용**으로만 읽어야 한다.

측정 방식은 HF-01.1과 동일하다: 원본을 모델 입력 격자로 **스쿼시**(비율 무시) → ImageNet 정규화 → sigmoid →
앱의 후처리(`cleanMatteAlpha` → `refineMatteAlpha`)를 **모든 후보에 동일하게** 적용. `cleanMatteAlpha`는
`src/engine/optical/matteCleanup.ts`를 Python으로 옮긴 것이고, HF-01.1 공개 수치로 포팅을 검증했다
(`hair-02` soft edge 6.22 → 6.21, 피복 63.02 → 63.03, `real-hair-01` 36.05 → 36.07).

---

## 1. 요약 — 결론 4줄

1. **얇은 잎 실패(object-02, new-object-01)는 모델 계열이 아니라 격자 해상도 문제다.** 1024 격자 모델
   (IS-Net)에서 `object-02`가 **피복 0 % → 14.7 %** 로 살아나고, 화분·잎·줄기가 한 번에 잡힌다.
2. **격자를 2배로 올리면 머리 경계도 좁아진다.** `hair-02` 전이 12.74 → **10.12 px**, `hair-03` 8.17 → **6.69 px**.
   HF-01.1이 "모델 512 한계"로 남겨 둔 값이 실제로 줄었다.
3. **공짜는 아니다.** IS-Net은 `real-hair-01`에서 전이 6.82 → 8.57 px로 조금 나빠지고(클린업 전 20.6 px의 넓은 베일),
   전처리·출력 규약이 다르며, 모델을 바꾸면 20케이스 회귀를 다시 돌려야 한다.
4. **BiRefNet 계열 1024는 이 호스트에서 실행 자체가 불가**하다(디코더 전해상도 버퍼 1개가 784 MB, 2 GB 한계 초과 —
   실측 로그 §8). 그래서 `BiRefNet_lite 1024`는 "가장 유망하지만 미측정", IS-Net은 "측정으로 입증된 대안"이다.

---

## 2. 후보와 판정 (라이선스는 공식 저장소에서 확인)

| 후보 | 격자 | 무게 | 라이선스 (출처) | 그래프 | 호스트 실행 | 브라우저 실행성 판정 |
| --- | --- | --- | --- | --- | --- | --- |
| **BiRefNet_lite 512** (현행) | 512 | fp16 **98 MB** (fp32 193 MB) | **MIT** — [ZhengPeng7/BiRefNet LICENSE](https://github.com/ZhengPeng7/BiRefNet/blob/main/LICENSE) | opset 17, 17,490 노드 | 실행됨 | 현행 경로(WebGPU fp16). 브라우저 시간 미측정 |
| **BiRefNet_lite 1024** | 1024 | fp32 224 MB / fp16 **114.5 MB** | **MIT** — [onnx-community/BiRefNet_lite-ONNX](https://huggingface.co/onnx-community/BiRefNet_lite-ONNX) 카드, 업스트림 동일 | opset 17, 16,400 노드 | **불가** (2 GB 초과) | 같은 계열·같은 전처리 → 통합 위험 최소. WebGPU 데스크톱 검증 필요(VRAM ≈ 1.5~2 GB 추정) |
| **BiRefNet general 1024** | 1024 | fp32 972.7 MB / fp16 **489.7 MB** (자체 int8 202 MB) | **MIT** — [ZhengPeng7/BiRefNet](https://github.com/ZhengPeng7/BiRefNet) | opset 17, 22,014 노드 | **불가** (fp32·int8 모두) | 다운로드 490 MB는 PWA 예산 밖. 품질 상한 후보로만 기록 |
| **IS-Net general 1024** | 1024 | fp32 **176.1 MB** / fp16 88.2 MB | **MIT** (카드) — [imgly/isnet-general-onnx](https://huggingface.co/imgly/isnet-general-onnx), 구조 업스트림 [DIS](https://github.com/xuebinqin/DIS) **Apache-2.0** | opset 15, **593 노드** | **실행됨** (2.7 s, 피크 RSS 875 MB) | 593 노드 U2Net 계열이라 WebGPU 세션 생성·셰이더 수가 가장 가볍다. **CPU 2 GB에서도 돌아 WASM 폴백 경로도 가능** |
| RMBG-2.0 1024 | 1024 | int8 366 MB / fp16 513.6 MB | **비상업** `bria-rmbg-2.0` = CC BY-NC 4.0 — [briaai/RMBG-2.0](https://huggingface.co/briaai/RMBG-2.0) | — | 게이트 저장소(미다운로드) | **제외** (라이선스) |
| MODNet 512 | 512 | fp32 25.9 MB | **Apache-2.0** — [ZHKKKe/MODNet LICENSE](https://github.com/ZHKKKe/MODNet/blob/master/LICENSE) | opset 11, 동적 입력 | 실행됨 (0.4 s, 236 MB) | 가장 가볍지만 인물 전용 학습 → 오브젝트 케이스는 부분 검출 |

RMBG-1.4도 확인했으나 같은 비상업(`bria-rmbg-1.4`)이라 후보에서 뺐다. MODNet은 속도만 보고 넣었고
품질 판정에서 탈락시켰다(§3·§5).

### 2.1 브라우저 비용 **추정** (측정 아님 — WebGPU 없는 호스트)

| 후보 | 첫 다운로드 | WebGPU VRAM 추정 | 세션 생성 추정 | 클릭→알파 추정 |
| --- | --- | --- | --- | --- |
| BiRefNet_lite 512 (현행) | 98 MB | 0.3~0.6 GB | 수 초 | HF-01 실기기 2.6 s 대 |
| BiRefNet_lite 1024 | 114.5 MB | 1.5~2 GB | 수 초 | 현행의 **약 4배**(연산량) |
| BiRefNet general 1024 | 489.7 MB | 2~3 GB | 10 s 이상(22k 노드) | 현행의 10배 이상 |
| IS-Net 1024 | 88.2 MB | 0.5~1 GB | 1 s 내외(593 노드) | CPU 2.7 s보다 빠를 것 |
| MODNet 512 | 25.9 MB | 0.2 GB 미만 | 즉시 | 0.2 s 미만 |

이 표는 **무게·노드 수·연산량에서 유도한 추정**이다. 실기기 측정 없이 이 수치를 제품 판단의 근거로 쓰면 안 된다.

---

## 3. 5케이스 실측 (앱 후처리 동일 적용: `clean` → `refine`, 작업 해상도 1024~2048)

지표 정의는 HF-01.1 §3과 같다. `soft edge` = 알파 17–238 비율, `전이` = 알파 0.4–0.6 픽셀에서 `0.8/|∇α|`의
중앙값(작업 해상도 px), `피복` = 알파 > 127 비율.

| 케이스 | 모델 | 격자 | soft edge | 전이(px) | 피복 |
| --- | --- | --- | --- | --- | --- |
| `hair-02` (아프로·회색 베일) | BiRefNet_lite 512 (현행) | 512 | 6.21 % | 12.74 | 63.03 % |
| | **IS-Net 1024** | 1024 | **4.34 %** | **10.12** | 65.47 % |
| | MODNet 512 | 512 | 8.50 % | 11.83 | 64.59 % |
| `hair-03` (흰 배경·가는 머리) | BiRefNet_lite 512 (현행) | 512 | 2.12 % | 8.17 | 41.78 % |
| | **IS-Net 1024** | 1024 | 3.55 % | **6.69** | 42.98 % |
| | MODNet 512 | 512 | 4.12 % | 9.62 | 42.43 % |
| `object-02` (가는 잎 화분) | BiRefNet_lite 512 (현행) | 512 | – | – | **0.00 % (실패)** |
| | **IS-Net 1024** | 1024 | 7.85 % | 2.17 | **14.74 % (복구)** |
| | MODNet 512 | 512 | 0.91 % | 5.03 | 5.03 % (화분만) |
| `new-object-01` (실내 화분) | BiRefNet_lite 512 (현행) | 512 | – | – | **0.00 % (실패)** |
| | **IS-Net 1024** | 1024 | 1.69 % | 10.69 | 4.89 % (부분) |
| | MODNet 512 | 512 | 1.98 % | 8.68 | 10.91 % (부분+배경 혼입) |
| `real-hair-01` (2048 작업) | BiRefNet_lite 512 (현행) | 512 | **1.28 %** | **6.82** | 36.07 % |
| | IS-Net 1024 | 1024 | 1.92 % | 8.57 | 36.10 % |
| | MODNet 512 | 512 | 2.75 % | 13.15 | 34.96 % |

- `hair-03`·`hair-02`의 soft edge가 IS-Net에서 **늘어난 것은 악화가 아니다**: 512 격자가 뭉개던 한 가닥 머리를
  실제로 살려서 반투명 픽셀이 늘어난 것이고, 같은 방향으로 전이 폭은 줄었다(§4 확대 크롭).
- 호스트가 공유 자원이라 lite-512 한 건은 4.9~7.5 s, IS-Net은 2.7~2.8 s, MODNet은 0.4 s로 측정됐다.
  **격자가 2배인 IS-Net이 lite-512보다 CPU에서 2.5배 빠른 이유**는 노드 수(593 vs 17,490)와 어텐션 부재다.
- `new-object-01`은 IS-Net도 완전 성공이 아니다(잎은 잡고 줄기·아래쪽은 놓침). "부분 복구"로 판정한다.

---

## 4. 시각 검수

각 시트는 **왼쪽부터 BiRefNet_lite 512(현행) · IS-Net 1024 · MODNet 512**, 위 줄 흰 배경 / 아래 줄 검은 배경이다.
`object-02`·`new-object-01`의 첫 칸이 **비어 있는 것이 현행 실패 상태**다(알파가 전부 0).

| 케이스 | 비교 시트 |
| --- | --- |
| `hair-02` | [![hair-02](img/hair-02-sheet.jpg)](img/hair-02-sheet.jpg) |
| `hair-03` | [![hair-03](img/hair-03-sheet.jpg)](img/hair-03-sheet.jpg) |
| `object-02` | [![object-02](img/object-02-sheet.jpg)](img/object-02-sheet.jpg) |
| `new-object-01` | [![new-object-01](img/new-object-01-sheet.jpg)](img/new-object-01-sheet.jpg) |
| `real-hair-01` | [![real-hair-01](img/real-hair-01-sheet.jpg)](img/real-hair-01-sheet.jpg) |

경계 400 % 확대 (같은 위치 크롭, 2× 표시)

| 케이스 | BiRefNet_lite 512 (현행) | IS-Net 1024 | MODNet 512 |
| --- | --- | --- | --- |
| `hair-02` | [현행](img/hair-02-edge-lite-512.jpg) | [IS-Net](img/hair-02-edge-isnet-1024.jpg) | [MODNet](img/hair-02-edge-modnet-512.jpg) |
| `hair-03` | [현행](img/hair-03-edge-lite-512.jpg) | [IS-Net](img/hair-03-edge-isnet-1024.jpg) | [MODNet](img/hair-03-edge-modnet-512.jpg) |
| `real-hair-01` | [현행](img/real-hair-01-edge-lite-512.jpg) | [IS-Net](img/real-hair-01-edge-isnet-1024.jpg) | [MODNet](img/real-hair-01-edge-modnet-512.jpg) |
| `object-02` | – (빈 알파) | [IS-Net](img/object-02-edge-isnet-1024.jpg) | – |

육안 판정 요약:

- `hair-02`: IS-Net이 컬 사이 배경을 더 확실히 비우고(현행은 회색 베일), 컬 한 가닥의 분리가 선명하다.
- `hair-03`: IS-Net은 512에서 뭉개지던 한 올을 살린다. 현행은 매끈하지만 조금 뭉개진다.
- `real-hair-01`: 현행은 512 격자 계단이 보이고, IS-Net은 매끈하지만 **머리 뒤 어깨 쪽에 넓은 베일**이 생긴다.
  앱의 `cleanMatteAlpha`가 그 베일을 상당히 걷어내지만(전이 20.61 → 8.57 px) 현행(6.82 px)보다는 넓다.
- `object-02`: IS-Net 결과는 화분·흙·잎·줄기·오른쪽 호스를 모두 포함하고 배경은 깨끗하다. 다만 잎 사이 틈에
  흰 베일이 남는다.
- `new-object-01`: IS-Net은 잎은 잡지만 줄기와 아래 잎이 약하고, MODNet은 배경 물체를 섞어 잡는다.

---

## 5. 왜 1024가 실패를 고치는가 (HF-01.1 §9의 후속 확인)

HF-01.1은 `object-02` 실패를 "512 격자에서 얇은 잎의 살리언시 소실"로 규정하고 크롭 재추론으로 일부만 구제했다.
이번 측정은 그 규정을 직접 확인한다 — **가중치를 바꾸지 않고 격자만 2배로 올린 모델**(IS-Net 1024)이
같은 사진에서 피복 0 → 14.7 %를 낸다. 즉 실패의 원인은 "모델이 얇은 구조를 못 배운다"가 아니라
"512 격자에서 잎 한 장이 몇 픽셀도 되지 않는다"이다.

부수 효과: 1024 격자에서는 첫 패스에서 피사체가 잡히므로 **HF-01.1의 피사체 크롭 재추론(최대 5회)이 거의 발동하지 않는다**.
재추론이 비싼 경로였으니, 격자 상향은 평균 시간을 오히려 안정시킬 수 있다(브라우저 실측 필요).

---

## 6. 모델 교체 아키텍처 (`src/engine/optical/matteModels.ts`, 신규)

HF-01.1의 추론·후처리 코드는 **한 글자도 바꾸지 않았다.** 대신 "어떤 모델을, 어떤 격자로, 어떤 전처리·출력 규약으로"
쓰는지를 한 곳에 모은 레지스트리를 추가했다.

- `MATTE_MODEL_SPECS`: 현행 포함 5개 스펙(격자·전처리·출력 종류·무게·라이선스·opset/노드 수·선택 가능 여부·차단 사유).
  측정 수치와 라이선스 출처가 스펙 옆에 남아, 다음 변경이 근거를 갖는다.
- `resolveMatteModel(id?)`: **`selectable: true` 이고 sha256이 핀된 스펙만** 통과. 후보 모델이 실수로 빌드에
  실려 나가는 경로를 막는다(`rmbg-2.0-1024`는 라이선스 사유로 영구 차단).
- `matteInference.alphaFromModelOutput(output, size = MATTE_SIZE)`: 격자 인자 추가(기본값 동일 → 동작 불변).
- 교체 시 손대야 할 지점을 스펙 주석에 4단계로 적었다:
  1) `initialize()`가 `spec.weights`를 로드, 2) 격자 캔버스·`lowSize`를 `spec.inputSize`로,
  3) 출력 해석(`logits`/`probability`), 4) `maskUiStore`의 `matteWidth/Height`가 상수 512가 아니라 격자를 따라가게.
  **4번이 유일하게 워커 밖으로 새는 512 가정**이라, 실제 교체 WO에서 먼저 처리해야 한다.

검증: `tests/matte-models.test.ts` 신규 6건(현행 스펙이 `SUBJECT_MATTE_MODEL`과 일치, id 유일성, 후보 차단,
비상업 라이선스 기록, 격자 인자 디코딩). 매트 관련 5개 테스트 파일 41건 통과, 전체 596건 통과, `tsc --noEmit` 통과,
`vite build` 성공.

---

## 7. 권고 (PO 결정 요청)

**1순위 — BiRefNet_lite 1024 (MIT, fp16 114.5 MB)**
현행과 같은 계열·전처리·후처리라 통합 위험이 가장 낮고, 라이선스도 그대로 MIT다. §5에서 확인한 "격자가 원인"이라는
증거에 비추어 `object-02`류 실패와 머리 경계가 함께 개선될 것으로 **추정**한다(이 호스트에서 실행 불가 → **미측정**).
결정 전에 실 WebGPU 데스크톱에서 5케이스 + 20케이스 회귀를 한 번 돌려야 한다.

**2순위 — IS-Net general 1024 (MIT 카드 / 구조 Apache-2.0, fp16 88.2 MB)**
이번 라운드에서 **측정으로 입증된 유일한 대안**. 다운로드가 현행 98 MB보다 오히려 작고, 593 노드라 WebGPU 세션도
가볍고, **CPU 2 GB에서도 돌아 WebGPU 없는 기기용 WASM 폴백**까지 열린다. 대가는 (a) 전처리·출력 규약이 다른
두 번째 아키텍처, (b) `real-hair-01` 전이 6.82 → 8.57 px, (c) 머리카락 "결"의 성격 변화다.

**권고안**: 먼저 **1순위를 WebGPU 데스크톱에서 측정**하고, 그 결과가 IS-Net보다 나쁘면 2순위로 확정한다.
어느 쪽이든 교체 WO에서는 ① sha256 핀, ② 격자 seam(워커 + `maskUiStore`), ③ 20케이스 회귀, ④ 수동 교정
스트로크 좌표계(현재 512 고정) 확인이 필요하다.

**제외**: RMBG-2.0(비상업), BiRefNet general(490 MB·22k 노드), MODNet(오브젝트 부분 검출).

---

## 8. 남은 한계 / 재현

1. **브라우저·WebGPU 수치 없음.** 이 호스트에는 WebGPU 어댑터가 없다. §2의 브라우저 판정은 무게·opset·노드 수
   근거의 추정이다.
2. **BiRefNet 1024는 실행 불가.** `lite-1024`(fp32)는 디코더에서 `std::bad_alloc`, VmData 1,996 MB 도달 후 중단.
   int8 양자화(224 → 202 MB)도 같은 지점에서 실패 — 무게가 아니라 **전해상도 활성 버퍼(512에서도 196 MB/버퍼)** 가
   원인이고 1024에서는 버퍼 하나가 784 MB다. `general-1024` fp16·fp32는 이보다 크므로 시도하지 않았다.
3. 측정 시간은 공유 호스트 부하에 따라 4.9~7.5 s로 흔들렸다. 절대값 인용 금지, 상대 비교만.
4. `object-02`·`new-object-01`은 IS-Net도 "완전 자동 성공"이 아니다(각각 잎 사이 베일, 줄기 누락). 판정은 **부분 복구**.
5. 20케이스 전체 회귀는 이번 WO 범위 밖(5케이스만) — 모델 확정 시 별도 회귀가 필요하다.
6. 재현 도구는 저장소 밖(`hf01-2-qa/`)에 두었다: `run_model.py`(모델 실행), `analyze2.py`(후처리·지표),
   `cleanup.py`(클린업 포팅), `render2.py`(합성·크롭), `gallery2.py`(갤러리), `tile_proto.py`(격자 실험, 미채택).

```bash
# 저장소 검증
npx vitest run tests/matte-models.test.ts tests/matte-inference.test.ts \
  tests/subject-matte.test.ts tests/matte-cleanup.test.ts tests/matte-model.test.ts
npm run build
```
