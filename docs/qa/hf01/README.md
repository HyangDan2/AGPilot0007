# HF-01 Step 1 — PO Visual Inspection

동결 코드 `9151d7e` · 원본 증빙 커밋 `b905a3c` · 기존 HTML의 이미지와 설명을 그대로 재사용한 GitHub 검수용 갤러리.

기존 보고 집계: 자동 9/14, ≤2획 포함 11/14. 아래 판정은 Q02/Q00의 제출 판정이며 독립 시각 검수 결과가 아닙니다. 이미지 클릭 시 원본 크기 파일로 이동합니다.

[기존 HTML 소스](index.html) · [Manifest](manifest.json)

## #2 인물 · 아프로/수염 person-hair-02교정 필요/≤2획

soft edge 10.0% · 추론 2.41 s · 보정 0.07 s — 아프로 뒤 회색 배경 잔상(≤2px halo 초과), 초록 프린지 — 교정 필요

> 실패/한계 케이스: 자동 알파에 배경 잔상이 남아 ≤2px halo 기준을 초과합니다. 본 라운드는 추가 QA·교정 캡처 금지 지시에 따라 수동 before/after 증빙이 없습니다. 자동 결과·알파·경계 확대만 제출합니다.

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![person-hair-02](thumb/person-hair-02-original.png)](img/original/person-hair-02.png) | [![person-hair-02](thumb/person-hair-02-alpha.png)](img/alpha/person-hair-02.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![person-hair-02](thumb/person-hair-02-cutout.png)](img/cutout/person-hair-02.png) | [![person-hair-02](thumb/person-hair-02-white.png)](img/white/person-hair-02.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![person-hair-02](thumb/person-hair-02-black.png)](img/black/person-hair-02.png) | [![person-hair-02](thumb/person-hair-02-edges-400.png)](img/boundary/person-hair-02-edges-400.png) |

| ⑥ 경계 100% (앱 인스펙터) | ⑥' 머리카락 경계 1:1 크롭 300px (x32,y176) → 2× 표시 — 파생 |
| --- | --- |
| [![person-hair-02](thumb/person-hair-02-edges-100.png)](img/boundary/person-hair-02-edges-100.png) | [![person-hair-02](thumb/person-hair-02-crop-original-2x.png)](img/boundary/person-hair-02-crop-original-300.png) |

**⑥' 같은 위치 Alpha Mask 경계 → 2× 표시 — 파생**

[![person-hair-02](thumb/person-hair-02-crop-alpha-2x.png)](img/boundary/person-hair-02-crop-alpha-300.png)

## #3 인물 · 긴 흑발 person-hair-03교정 필요/≤2획

soft edge 5.2% · 추론 2.43 s · 보정 0.06 s — 흰 배경 베일 잔상(≤2px halo 초과) — 교정 필요

> 실패/한계 케이스: 자동 알파에 배경 잔상이 남아 ≤2px halo 기준을 초과합니다. 본 라운드는 추가 QA·교정 캡처 금지 지시에 따라 수동 before/after 증빙이 없습니다. 자동 결과·알파·경계 확대만 제출합니다.

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![person-hair-03](thumb/person-hair-03-original.png)](img/original/person-hair-03.png) | [![person-hair-03](thumb/person-hair-03-alpha.png)](img/alpha/person-hair-03.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![person-hair-03](thumb/person-hair-03-cutout.png)](img/cutout/person-hair-03.png) | [![person-hair-03](thumb/person-hair-03-white.png)](img/white/person-hair-03.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![person-hair-03](thumb/person-hair-03-black.png)](img/black/person-hair-03.png) | [![person-hair-03](thumb/person-hair-03-edges-400.png)](img/boundary/person-hair-03-edges-400.png) |

| ⑥ 경계 100% (앱 인스펙터) | ⑥' 머리카락 경계 1:1 크롭 300px (x620,y120) → 2× 표시 — 파생 |
| --- | --- |
| [![person-hair-03](thumb/person-hair-03-edges-100.png)](img/boundary/person-hair-03-edges-100.png) | [![person-hair-03](thumb/person-hair-03-crop-original-2x.png)](img/boundary/person-hair-03-crop-original-300.png) |

**⑥' 같은 위치 Alpha Mask 경계 → 2× 표시 — 파생**

[![person-hair-03](thumb/person-hair-03-crop-alpha-2x.png)](img/boundary/person-hair-03-crop-alpha-300.png)

## #10 화분 식물 · 잎 윤곽 object-02실패(모델 한계)

soft edge 0.0% · 추론 2.55 s · 보정 0.03 s — 자동 알파 전체 0(빈 결과) — 모델 실패. Focus 11획 수동 페인트 폴백

> 수동 교정: Focus 11획 (수동 페인트) — alphaSum 0→34,806,718, soft 0%→25.73%. ④는 보정 누끼에서 파생한 합성입니다(재추론 없음).

> 모델 한계(자동 분할 실패): 자동 알파 전체 0 → ② Alpha Mask는 전부 검정, ③ 누끼/④ 흰 배경/⑤ 검은 배경은 빈 결과입니다. 아래 수동 페인트 11획 폴백 결과가 실제 사용 경로입니다.

| ① 원본 이미지 | ②-1 보정 전 누끼 |
| --- | --- |
| [![object-02](thumb/object-02-original.png)](img/original/object-02.png) | [![object-02](thumb/object-02-before-cutout.png)](img/manual/object-02-before-cutout.png) |

| ②-2 보정 후 누끼 | ②-3 MatteInspector 100% (스트로크 숨김) |
| --- | --- |
| [![object-02](thumb/object-02-after-cutout.png)](img/manual/object-02-after-cutout.png) | [![object-02](thumb/object-02-after-clean-cutout-100.png)](img/manual/object-02-after-clean-cutout-100.png) |

| ④-1 보정 전 흰 배경 (파생) | ④-2 보정 후 흰 배경 (파생) |
| --- | --- |
| [![object-02](thumb/object-02-before-white.png)](img/manual/object-02-before-white.png) | [![object-02](thumb/object-02-after-white.png)](img/manual/object-02-after-white.png) |

| ⑥-1 보정 전 경계 100% | ⑥-2 보정 후 경계 100% |
| --- | --- |
| [![object-02](thumb/object-02-before-edges.png)](img/manual/object-02-before-edges-100.png) | [![object-02](thumb/object-02-after-edges.png)](img/manual/object-02-after-edges-100.png) |

| ⑦ 보정 후 앱 화면(스트로크 숨김) | ⑧ 보정 전 자동 Alpha Mask |
| --- | --- |
| [![object-02](thumb/object-02-after-clean-1440.png)](img/manual/object-02-after-clean-1440.png) | [![object-02](thumb/object-02-alpha.png)](img/alpha/object-02.png) |

## #1 인물 · 바람에 날리는 금발 person-hair-01사용 가능

soft edge 9.8% · 추론 2.56 s · 보정 0.07 s — 잔머리 스트랜드 보존; 초록 프린지 관찰

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![person-hair-01](thumb/person-hair-01-original.png)](img/original/person-hair-01.png) | [![person-hair-01](thumb/person-hair-01-alpha.png)](img/alpha/person-hair-01.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![person-hair-01](thumb/person-hair-01-cutout.png)](img/cutout/person-hair-01.png) | [![person-hair-01](thumb/person-hair-01-white.png)](img/white/person-hair-01.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![person-hair-01](thumb/person-hair-01-black.png)](img/black/person-hair-01.png) | [![person-hair-01](thumb/person-hair-01-edges-400.png)](img/boundary/person-hair-01-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![person-hair-01](thumb/person-hair-01-edges-100.png)](img/boundary/person-hair-01-edges-100.png)

## #4 인물 · 앞머리 person-hair-04사용 가능

soft edge 3.7% · 추론 2.57 s · 보정 0.06 s — 초록 프린지 관찰

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![person-hair-04](thumb/person-hair-04-original.png)](img/original/person-hair-04.png) | [![person-hair-04](thumb/person-hair-04-alpha.png)](img/alpha/person-hair-04.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![person-hair-04](thumb/person-hair-04-cutout.png)](img/cutout/person-hair-04.png) | [![person-hair-04](thumb/person-hair-04-white.png)](img/white/person-hair-04.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![person-hair-04](thumb/person-hair-04-black.png)](img/black/person-hair-04.png) | [![person-hair-04](thumb/person-hair-04-edges-400.png)](img/boundary/person-hair-04-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![person-hair-04](thumb/person-hair-04-edges-100.png)](img/boundary/person-hair-04-edges-100.png)

## #5 고양이 · 긴 털 fur-animal-01교정 필요/≤2획

soft edge 6.6% · 추론 2.49 s · 보정 0.05 s — 흰 배경 천 조각이 유령으로 남음 — Eraser 2획으로 사용 가능

> 수동 교정: Eraser 2획 — soft 6.58%→5.57%, alphaSum 168,761,648→165,527,833. ④는 보정 누끼에서 파생한 합성입니다(재추론 없음).

| ① 원본 이미지 | ②-1 보정 전 누끼 |
| --- | --- |
| [![fur-animal-01](thumb/fur-animal-01-original.png)](img/original/fur-animal-01.png) | [![fur-animal-01](thumb/fur-animal-01-before-cutout.png)](img/manual/fur-animal-01-before-cutout.png) |

| ②-2 보정 후 누끼 | ②-3 MatteInspector 100% (스트로크 숨김) |
| --- | --- |
| [![fur-animal-01](thumb/fur-animal-01-after-cutout.png)](img/manual/fur-animal-01-after-cutout.png) | [![fur-animal-01](thumb/fur-animal-01-after-clean-cutout-100.png)](img/manual/fur-animal-01-after-clean-cutout-100.png) |

| ④-1 보정 전 흰 배경 (파생) | ④-2 보정 후 흰 배경 (파생) |
| --- | --- |
| [![fur-animal-01](thumb/fur-animal-01-before-white.png)](img/manual/fur-animal-01-before-white.png) | [![fur-animal-01](thumb/fur-animal-01-after-white.png)](img/manual/fur-animal-01-after-white.png) |

| ⑥-1 보정 전 경계 100% | ⑥-2 보정 후 경계 100% |
| --- | --- |
| [![fur-animal-01](thumb/fur-animal-01-before-edges.png)](img/manual/fur-animal-01-before-edges-100.png) | [![fur-animal-01](thumb/fur-animal-01-after-edges.png)](img/manual/fur-animal-01-after-edges-100.png) |

| ⑦ 보정 후 앱 화면(스트로크 숨김) | ⑧ 보정 전 자동 Alpha Mask |
| --- | --- |
| [![fur-animal-01](thumb/fur-animal-01-after-clean-1440.png)](img/manual/fur-animal-01-after-clean-1440.png) | [![fur-animal-01](thumb/fur-animal-01-alpha.png)](img/alpha/fur-animal-01.png) |

## #6 개 · 곱슬 털 fur-animal-02사용 가능

soft edge 4.7% · 추론 2.45 s · 보정 0.04 s — 주황/적색 프린지 관찰

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![fur-animal-02](thumb/fur-animal-02-original.png)](img/original/fur-animal-02.png) | [![fur-animal-02](thumb/fur-animal-02-alpha.png)](img/alpha/fur-animal-02.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![fur-animal-02](thumb/fur-animal-02-cutout.png)](img/cutout/fur-animal-02.png) | [![fur-animal-02](thumb/fur-animal-02-white.png)](img/white/fur-animal-02.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![fur-animal-02](thumb/fur-animal-02-black.png)](img/black/fur-animal-02.png) | [![fur-animal-02](thumb/fur-animal-02-edges-400.png)](img/boundary/fur-animal-02-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![fur-animal-02](thumb/fur-animal-02-edges-100.png)](img/boundary/fur-animal-02-edges-100.png)

## #7 개 · 흰 털 fur-animal-03사용 가능

soft edge 5.6% · 추론 2.49 s · 보정 0.04 s — 가장 깨끗한 케이스

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![fur-animal-03](thumb/fur-animal-03-original.png)](img/original/fur-animal-03.png) | [![fur-animal-03](thumb/fur-animal-03-alpha.png)](img/alpha/fur-animal-03.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![fur-animal-03](thumb/fur-animal-03-cutout.png)](img/cutout/fur-animal-03.png) | [![fur-animal-03](thumb/fur-animal-03-white.png)](img/white/fur-animal-03.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![fur-animal-03](thumb/fur-animal-03-black.png)](img/black/fur-animal-03.png) | [![fur-animal-03](thumb/fur-animal-03-edges-400.png)](img/boundary/fur-animal-03-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![fur-animal-03](thumb/fur-animal-03-edges-100.png)](img/boundary/fur-animal-03-edges-100.png)

## #8 토끼 fur-animal-04사용 가능

soft edge 3.7% · 추론 2.53 s · 보정 0.04 s — 가장 깨끗한 케이스

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![fur-animal-04](thumb/fur-animal-04-original.png)](img/original/fur-animal-04.png) | [![fur-animal-04](thumb/fur-animal-04-alpha.png)](img/alpha/fur-animal-04.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![fur-animal-04](thumb/fur-animal-04-cutout.png)](img/cutout/fur-animal-04.png) | [![fur-animal-04](thumb/fur-animal-04-white.png)](img/white/fur-animal-04.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![fur-animal-04](thumb/fur-animal-04-black.png)](img/black/fur-animal-04.png) | [![fur-animal-04](thumb/fur-animal-04-edges-400.png)](img/boundary/fur-animal-04-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![fur-animal-04](thumb/fur-animal-04-edges-100.png)](img/boundary/fur-animal-04-edges-100.png)

## #9 자전거 · 스포크/프레임 object-01사용 가능

soft edge 10.3% · 추론 2.55 s · 보정 0.03 s — 가장 깨끗한 케이스

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![object-01](thumb/object-01-original.png)](img/original/object-01.png) | [![object-01](thumb/object-01-alpha.png)](img/alpha/object-01.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![object-01](thumb/object-01-cutout.png)](img/cutout/object-01.png) | [![object-01](thumb/object-01-white.png)](img/white/object-01.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![object-01](thumb/object-01-black.png)](img/black/object-01.png) | [![object-01](thumb/object-01-edges-400.png)](img/boundary/object-01-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![object-01](thumb/object-01-edges-100.png)](img/boundary/object-01-edges-100.png)

## #11 마른 꽃 · 가는 줄기 object-03사용 가능

soft edge 8.7% · 추론 2.44 s · 보정 0.03 s — 상단 배경 부유물 관찰

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![object-03](thumb/object-03-original.png)](img/original/object-03.png) | [![object-03](thumb/object-03-alpha.png)](img/alpha/object-03.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![object-03](thumb/object-03-cutout.png)](img/cutout/object-03.png) | [![object-03](thumb/object-03-white.png)](img/white/object-03.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![object-03](thumb/object-03-black.png)](img/black/object-03.png) | [![object-03](thumb/object-03-edges-400.png)](img/boundary/object-03-edges-400.png) |

**⑥ 경계 100% (앱 인스펙터)**

[![object-03](thumb/object-03-edges-100.png)](img/boundary/object-03-edges-100.png)

## #12 의자 · 가는 다리 object-04교정 필요/≤2획

soft edge 6.1% · 추론 2.54 s · 보정 0.03 s — 뒤쪽 다리 하단 유실 — Focus 1획으로 사용 가능

> 수동 교정: Focus 1획 — soft 6.11%→6.20%, alphaSum 26,174,624→26,274,318. ④는 보정 누끼에서 파생한 합성입니다(재추론 없음).

| ① 원본 이미지 | ②-1 보정 전 누끼 |
| --- | --- |
| [![object-04](thumb/object-04-original.png)](img/original/object-04.png) | [![object-04](thumb/object-04-before-cutout.png)](img/manual/object-04-before-cutout.png) |

| ②-2 보정 후 누끼 | ②-3 MatteInspector 100% (스트로크 숨김) |
| --- | --- |
| [![object-04](thumb/object-04-after-cutout.png)](img/manual/object-04-after-cutout.png) | [![object-04](thumb/object-04-after-clean-cutout-100.png)](img/manual/object-04-after-clean-cutout-100.png) |

| ④-1 보정 전 흰 배경 (파생) | ④-2 보정 후 흰 배경 (파생) |
| --- | --- |
| [![object-04](thumb/object-04-before-white.png)](img/manual/object-04-before-white.png) | [![object-04](thumb/object-04-after-white.png)](img/manual/object-04-after-white.png) |

| ⑥-1 보정 전 경계 100% | ⑥-2 보정 후 경계 100% |
| --- | --- |
| [![object-04](thumb/object-04-before-edges.png)](img/manual/object-04-before-edges-100.png) | [![object-04](thumb/object-04-after-edges.png)](img/manual/object-04-after-edges-100.png) |

| ⑦ 보정 후 앱 화면(스트로크 숨김) | ⑧ 보정 전 자동 Alpha Mask |
| --- | --- |
| [![object-04](thumb/object-04-after-clean-1440.png)](img/manual/object-04-after-clean-1440.png) | [![object-04](thumb/object-04-alpha.png)](img/alpha/object-04.png) |

## #13 실사 · 긴 흑발 (CC0, 20.5 MP) real-hair-01사용 가능

soft edge 2.7% · 추론 2.45–3.22 s · 보정 0.13–0.16 s — 400%에서 가는 흑발 스트랜드 보존, 프린지 미관찰

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![real-hair-01](thumb/real-hair-01-original.png)](img/original/real-hair-01.jpg) | [![real-hair-01](thumb/real-hair-01-alpha.png)](img/alpha/real-hair-01.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![real-hair-01](thumb/real-hair-01-cutout.png)](img/cutout/real-hair-01.png) | [![real-hair-01](thumb/real-hair-01-white.png)](img/white/real-hair-01.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![real-hair-01](thumb/real-hair-01-black.png)](img/black/real-hair-01.png) | [![real-hair-01](thumb/real-hair-01-edges-400.png)](img/boundary/real-hair-01-edges-400.png) |

| ⑥ 경계 100% (앱 인스펙터) | ⑦ 보정 비교: bilinear (진단 렌더, 앱 캡처 아님) |
| --- | --- |
| [![real-hair-01](thumb/real-hair-01-edges-100.png)](img/boundary/real-hair-01-edges-100.png) | [![real-hair-01](thumb/diag-real-hair-01-bilinear.png)](img/boundary/diag-real-hair-01-bilinear.png) |

| ⑦ 보정 비교: joint-bilateral refined (진단 렌더) | ②' 작업 해상도 알파 (2048×1441, 파생 리사이즈) |
| --- | --- |
| [![real-hair-01](thumb/diag-real-hair-01-refined.png)](img/boundary/diag-real-hair-01-refined.png) | [![real-hair-01](thumb/real-hair-01-alpha-working.png)](img/alpha/real-hair-01-working-2048.png) |

## #14 실사 · 백색 털 고양이 (CC0, 17.9 MP) real-fur-01사용 가능

soft edge 6.8% · 추론 2.59 s · 보정 0.12 s — 400%에서 수염·털 끝 보존, 프린지 미관찰

| ① 원본 이미지 (앱에 로드한 소스) | ② Alpha Mask (refined alpha 채널 추출) |
| --- | --- |
| [![real-fur-01](thumb/real-fur-01-original.png)](img/original/real-fur-01.jpg) | [![real-fur-01](thumb/real-fur-01-alpha.png)](img/alpha/real-fur-01.png) |

| ③ 투명 배경 누끼 (투명 PNG) | ④ 흰색 배경 합성 (파생) |
| --- | --- |
| [![real-fur-01](thumb/real-fur-01-cutout.png)](img/cutout/real-fur-01.png) | [![real-fur-01](thumb/real-fur-01-white.png)](img/white/real-fur-01.png) |

| ⑤ 검은색 배경 합성 (파생) | ⑥ 경계 확대 400% (앱 인스펙터) |
| --- | --- |
| [![real-fur-01](thumb/real-fur-01-black.png)](img/black/real-fur-01.png) | [![real-fur-01](thumb/real-fur-01-edges-400.png)](img/boundary/real-fur-01-edges-400.png) |

| ⑥ 경계 100% (앱 인스펙터) | ⑦ 보정 비교: bilinear (진단 렌더, 앱 캡처 아님) |
| --- | --- |
| [![real-fur-01](thumb/real-fur-01-edges-100.png)](img/boundary/real-fur-01-edges-100.png) | [![real-fur-01](thumb/diag-real-fur-01-bilinear.png)](img/boundary/diag-real-fur-01-bilinear.png) |

| ⑦ 보정 비교: joint-bilateral refined (진단 렌더) | ②' 작업 해상도 알파 (2048×1365, 파생 리사이즈) |
| --- | --- |
| [![real-fur-01](thumb/diag-real-fur-01-refined.png)](img/boundary/diag-real-fur-01-refined.png) | [![real-fur-01](thumb/real-fur-01-alpha-working.png)](img/alpha/real-fur-01-working-2048.png) |

