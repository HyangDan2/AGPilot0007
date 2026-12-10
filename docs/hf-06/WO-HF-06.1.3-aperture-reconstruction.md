# WO-HF-06.1.3 Aperture-aware PSF Reconstruction

2026-12-11 KST · Engineering Closure · PO 인수 **PENDING**.

**PSF 후보 NO-GO.** 기존 제품 PSF를 유지했다. 공식 G06은 최대 절대 오차 64.39%, G07은 최대 +1150%로 실패했다. Apple M1에서 제품 B2를 원래 기준선과 비교한 G10은 공식 12개 경로 모두 통과했다. 최대 증가율은 Median +1.24%, P95 +10.22%였다.

| 리비전 | SHA | 역할 |
| --- | --- | --- |
| Frozen Work Order 기준 | `d08065a14bb2abbeceef9353419029648265d8ac` | 작업 분기점 |
| B0 | `db6ee33804e05b6b37dcc69a263dcf553b0ca0f6` | 공식 G10 기준 |
| B1 | `f9382bb005ab4b3fbe782a7ed7323e065d2f6081` | Frozen 제품 및 최적화 비교 기준 |
| B2 | `3ea6f64035dc4fac4886469ee97dfd0dafbc7a55` | 검증 코드, Engineering Artifact 대상 |

작업 브랜치는 `feat/hf-06-1-3-aperture-reconstruction`이다. 제품 변경은 `1420d43`에 모두 포함된다. G10 B0/B2 원시 기록의 `1420d43`, 제품 Gallery와 검증 스윕의 `97a0637`, 사진 심도 프로파일의 `3ea6f64`는 동일한 `src/`를 사용한다.

## 레퍼런스와 계측

R1은 조리개와 픽셀의 교차 면적을 정규화한다. 픽셀 중심은 정수이고 경계는 ±0.5픽셀이다. 원형 근사 면적 오차는 0.02% 이하다. R3는 동일한 중심과 회전을 사용해 픽셀 내부 격자를 독립 적분하고 FFT로 선형 합성곱을 검증한다. 원형 및 5·6·8·9 blade, 반경 14·26·48px, 회전 0·20°, 정렬과 분수 픽셀 위상의 총 60개 조건에서 32×32 R3와 R1의 정규화 PSF L1 차이는 0.0000195~0.000985였다. 대표 6 blade와 14px 반경에서 기존 밀집 래스터의 반 픽셀 오프셋에 해당하는 차이는 L1 0.07437이었다.

R2는 기존 128/256 Tap의 Golden Angle reject-and-use 좌표를 독립적으로 래스터화한 비교다. 256 Tap과 R1의 L1 차이는 0.225~1.744, 128→256 변화는 0.702~1.976이었다. 샘플 밀도가 낮은 조건에서는 참조 내부의 공백과 국소 피크가 남는다. G08 공식 판정은 기존 128/256 Tap 선형 RGB 고정 ROI 계약으로 재실행했다.

공식 G06은 반최대 면적의 등가 직경을 쓴다. 공식 G07은 중심 기반 피크에서 양쪽 10–90% 폭을 찾는다. 중심이 낮거나 내부 밝기 골이 깊으면 작은 내부 영역이나 잘못된 교차점에 민감하다. 6.1.3 독립 진단은 중앙 영역의 안정 피크, 64방향 조리개 경계와 외곽 10–90% 보간, 내부 변동계수와 Void Ratio, 외부 에너지, 유효 방향 수를 함께 기록한다. 프레임 범위 부족, 바닥 신호 또는 교차점 부재는 INVALID다. 공식 계측 수정은 **PO REVIEW REQUIRED**다.

## 후보 비교와 통합 결정

각 조건을 Preview와 Export 양쪽에서 비교했다. 적분한 셀 면적을 가중치로 쓰고 전체 에너지를 1로 정규화했다. 직사각형 지지는 최대 8·16개 셀, 이론적으로 적분 텍스처의 셀당 네 모서리 조회가 필요하다. 조회수는 준비 패스를 제외한 추정치다.

| 후보 | 지지 영역 | 진단 G06 최대 절대값 | 진단 G07 최대 증가 | 두 기준 충족 |
| --- | --- | ---: | ---: | ---: |
| A | 조리개로 정확히 자른 Voronoi 면적 적분 | 0.00% | <0.000001% | 120/120 CPU |
| B | Voronoi 셀의 실제 축 정렬 경계 사각형 | 15.29% | +3582.20% | 0/120 |
| F | 균일 간격 가로 스트립의 중점 폭 | 2.09% | +1366.45% | 0/120 |
| E | 수직 양쪽 림을 세분화한 가로 스트립 | 2.38% | +564.66% | 0/120 |

A는 조각난 비직사각형을 정확히 적분하는 CPU 오라클이다. 제한된 GPU 조회로 동일한 연산을 보장하는 방법은 확보하지 못했다. B의 경계 사각형은 셀 간 중첩과 조리개 외부 지지를 만든다. E는 F보다 경계를 개선했으나 림의 균일한 오차를 보장하지 못했다. E의 최악 내부 변동계수는 2.07%, 내부 Void Ratio는 0%, 외부 에너지는 5.27%였다. 480개 후보/조건의 에너지는 수치 오차 약 2×10⁻¹³ 이내에서 1이고, 집계 INVALID는 0건이었다. 방향·밝기·면적 및 에너지 항목을 분리하면 G06 통과가 G07 통과로 이어지지 않는 이유가 드러난다.

비등방 지지(C)는 회전 축마다 추가 적분 또는 조리개 경계에서 가변 지지를 요구하므로 실측 후보로 제작하지 않았다. 적분 영상(D)의 네 모서리 조회는 직사각형에만 직접 적용된다. 4K에서 정규화 누적합의 작은 차이 약 10⁻⁵를 RGBA16F의 약 10⁻⁴~10⁻³ ULP로 복원하면 상쇄 오차가 예상된다. 비직사각형 조각 적분, 유효 알파/경계별 적분 및 별도 메모리도 필요하다. 이 추정은 GPU 실측이 아니다. 품질을 통과한 A를 포함해 공식 제약을 함께 만족하는 GPU 후보를 확보하지 못했다.

제품 통합은 **NO-GO**다. PSF·CoC·footprint 0.50·정규화·선형광 RGBA16F·Preview 32 / Export 64 상한을 유지했다. 신규 Reconstruction 패스/텍스처 추가는 0이다. 기존 Optical Gather와 Composite는 한 draw를 공유한다. 검증 스윕에서 실제 제품 최대 사용량은 Preview 19, Export 59이고 별도 G10에서 Preview 26, Export 프로파일 최대 54였다.

## 하드웨어 GPU와 보호 경로

Apple M1, Chrome Headless 159, ANGLE Metal, `EXT_disjoint_timer_query_webgl2`. 기존 12개 필수 조건에서 768×512 및 769×513, Preview 26 Tap, CoC 48px, 동일 이미지·LUT·grain을 사용했다. 같은 GPU에서 시작 순서를 교대한 6개 블록에 버전별 12개 프레임을 측정했다. 공식 1,728개 유효 프레임, 제외 0개다. B0는 기존 비교 계약에 따라 강제 Custom 행에서도 원래 Native를 사용한다. B1/B2 비용 비교에서는 두 엔진에 동일한 Custom 강제를 적용했다. 각 GPU 총시간은 한 query로 측정했다. 별도 프레임의 Scene·Plate·Mip·Gather/Composite query와 CPU wall/submit은 원시 기록에 포함했다. 신규 PSF 다중 패스는 실행하지 않았다.

| 조건 | B0 Median → B2 ms | 변화 | B0 P95 → B2 ms | 변화 |
| --- | ---: | ---: | ---: | ---: |
| depth-no-matte:native | 1.502 → 1.190 | -20.77% | 4.578 → 4.255 | -7.06% |
| depth-no-matte:custom | 1.369 → 1.386 | +1.24% | 4.546 → 4.691 | +3.19% |
| depth-no-matte:odd | 1.745 → 1.495 | -14.31% | 4.440 → 4.732 | +6.57% |
| subject:native | 1.561 → 1.235 | -20.89% | 5.188 → 4.718 | -9.07% |
| subject:custom | 1.798 → 1.646 | -8.42% | 4.836 → 4.700 | -2.80% |
| subject:odd | 1.783 → 1.500 | -15.90% | 4.163 → 4.502 | +8.13% |
| depth:native | 2.013 → 1.871 | -7.03% | 2.108 → 2.231 | +5.85% |
| depth:custom | 1.997 → 1.855 | -7.09% | 2.506 → 2.397 | -4.34% |
| depth:odd | 2.022 → 1.919 | -5.11% | 2.207 → 2.432 | +10.22% |
| depth-plate:native | 2.441 → 2.130 | -12.76% | 2.949 → 2.429 | -17.65% |
| depth-plate:custom | 2.430 → 2.311 | -4.90% | 3.011 → 2.617 | -13.06% |
| depth-plate:odd | 2.487 → 2.323 | -6.58% | 3.041 → 2.835 | -6.77% |

B1 재현에서 이전 Subject Native +70.72%는 재현되지 않았고 B1 대비 B0는 +4.56%였다. 같은 재현에서 Depth without Matte의 Custom P95는 +50.87%, Depth Custom의 Median은 +24.39%를 기록했다. B2 최종 B0 비교에서는 각각 +3.19%, −7.09%였다. 별도의 B1/B2 교대 배치에서는 모든 공식 행의 최대 Median 증가가 +1.51%, 최대 P95 증가가 +1.72%였다. 최종 공식 측정의 최악 P95는 Depth Odd의 2.207→2.432ms다. 네 개 구간 표본에서 B2의 Custom 축소 비용은 0.625~1.046ms, B2 Gather/Composite는 1.466~1.684ms였다. 원래 B0는 Odd에서도 Native를 호출한다. 이 경로 차이가 비용 후보인 점은 확인했으나 독립 구간 표본으로 전체 P95의 원인을 단정할 수 없다. 초기 꼬리 회귀를 특정 패스나 호스트 부하에 귀속할 증거는 없다.

제품 교정은 실제 셰이더 축소에 도달하기 전까지 Custom 셰이더와 scratch 텍스처 할당을 지연한다. 768×512 Scene의 첫 scratch는 사용하지 않을 때 786,432 bytes, 384×256 Plate는 196,608 bytes의 RGBA16F 임시 할당이 사라진다. 짝수 direct blit과 Native 꼬리를 보존하며 실패 시 Texture Base Level을 복원한다. Matte 단축 경로에는 full-frame 투영과 원본 해상도 guide가 모두 필요하다. 얇은 머리카락, 부분 투명과 타일의 guard 대조는 최대 픽셀 차이 0이고 강제 축소 guide는 shortcut이 꺼졌다. 상수→비상수 Depth 교체가 guard를 다시 켰다. 각 mip의 독립 면적 적분 비교에서 Native/Custom 짝수 오차는 0, 홀수 Hybrid/Native 꼬리 실패를 포함한 최악 오차는 0.000605였다.

Cold frame 및 plan cache miss는 조건당 진단 표본 1개를 수집했다. Warm은 동일 plan 및 리소스의 cache hit다. 강제 Custom 경로의 clone cache miss는 미계측이다. Mip 객체는 재사용하나, 프레임 입력이 다시 렌더되면 mip 내용도 다시 생성한다. 공식 행은 상수 Depth다. Export step-depth와 실제 사진·matte에 합성 step-depth를 사용한 두 보조 행의 B2 대비 B0 P95 변화는 +9.79%, +3.22%다. 별도의 실사진 조건에서 HF‑02의 공개 재현용 Depth Anything V2 심도맵을 역변환해 입력한 결과는 B2 대비 B1 Median +0.45%, P95 −13.97%였다. 보존된 8-bit 심도 재생으로 추론 시간 자체는 측정 대상에서 제외했다.

## 공식 G01–G13 Scorecard

| Gate | 판정 | 증적 |
| --- | --- | --- |
| G01 제품 경로 | PASS | 실제 Renderer의 Subject, Depth, Depth+Plate 및 context recovery |
| G02 Linear-light / RGBA16F | PASS | 선형 ROI 및 RGBA16F mip level readback |
| G03 Mipmap lifecycle | PASS | Native·Custom·Hybrid·Level 0, 실패 주입 및 base/max 검증 |
| G04 경계 색 번짐 | PASS | 6개 고정 ROI에서 신규 번짐 최대 증가 0 |
| G05 Preview / Export | PASS | Product Gallery·GPU parity 및 제품 경로 회귀 |
| G06 공식 직경 ±5% | FAIL | 절대 최대 64.39% |
| G07 공식 Edge +10% | FAIL | 최대 +1150% |
| G08 공식 Linear-light RMSE | PASS | 0.03836710 OFF → 0.00847331 ON, 77.92% 개선. B1 재실행과 동일 |
| G09 DC ±1% | PASS | −0.01862% |
| G10 GPU Median / P95 | PASS | 12/12, 최악 +1.24% / +10.22% |
| G11 Beta 기능 | PASS | 최신 Beta 격리 통합, 아래 QA 기록 |
| G12 Production Build | PASS | 작업 브랜치와 격리 Beta 통합에서 Production 빌드 성공 |
| G13 고해상도 납품 | PASS | ZIP 검증 및 Engineering Pre-release |

## 진단 인수 및 필수 검증

실현 가능한 후보 중 E는 진단 직경을 통과했고 진단 Edge는 실패했다. G08·G09·G10의 공식 PASS는 선택 제품 B2에 해당한다. E의 CPU-only DC는 정규화로 유지됐고 실제 GPU 비용과 제품 보호는 검증되지 않았다. Preview/Export 추정 조회수 상한 내의 품질과 보호를 모두 입증한 제품 후보가 없어 진단 통합은 NO-GO다.

| ID | 판정 | 증적 |
| --- | --- | --- |
| V01 픽셀·회전·면적 정렬 | PASS | `calibration-final.log`, `optical/measurements.json`의 60개 조건 |
| V02 PSF 에너지·국소 피크·Void | PASS | R1, R2, R3, 실제 지지 영역의 에너지와 외부 분포. `candidate-comparison.csv`, `cell-supports.json` |
| V03 방향과 crossing 검교정 | PASS | 8개 검교정 테스트. 샘플 누락, 픽셀 위상·회전과 보간, INVALID. `directional-profile.json` |
| V04 기존 고표본 참조 편향 | PASS | R2 128/256과 R1·R3 비교, 반 픽셀 차이 포함. `referenceConvergence` |
| V05 Frozen 및 후보 RMSE | PASS | 공식 Frozen/Final 절대값 0.00847331 동일. 독립 60×60 선형 ROI에서 E의 identity OFF→256 RMSE 0.10986~0.50153, ON→256 0.000930~0.003565, ON→R3 0.000106~0.002053. E의 합성 ROI OFF/ON 개선율은 97.69~99.29%였다. 구조가 다른 identity 대조는 진단 전용이다. `frozen-official/`, `official/`, `textureRows` |
| V06 Fast Path 보호 | PASS | 보호 경계·해상도·타일 대조, 상수 Depth 갱신 및 context recovery. `safety-final.log` |
| V07 정밀도·Plate 유효도 | PASS | 공간 가변 유효도 및 고주파 대조, 4개 경로 Native/Custom readback. `safety-final.log` |
| V08 GPU 교대 측정 | PASS | 공식 12개와 보조 3개, 제외 사유 필드 및 별도 구간 측정. `final-gpu/`, `compare-gpu/`, `real-depth-gpu/` |

## QA 및 납품

- 작업 브랜치 단위 1,004개 PASS, 21개 skip. Apple M1 Product Renderer 및 신규 보호 검사 6개 PASS. Chromium의 하위 GLSL, Preview/Export parity, 렌즈 OFF 무손실 3개 PASS. 별도로 실행한 Matte WebGPU 미지원 UI 문구 테스트는 기대 문구와 구현 문구가 달라 실패했다. 문구 구현과 테스트는 Frozen과 B2 사이 동일하다. B1 독립 재실행에서도 동일한 문구 불일치가 재현됐다.
- 작업 브랜치 Production 빌드 성공. 기존 Vite 번들 크기 경고가 있다. Beta 기준 `a9fac9e924dbcda55140091aba69584978478b8e`에서 커밋 없는 격리 통합으로 Production 및 Beta 빌드 성공, 단위 1,008개 PASS, 21개 skip, 기본 서버 선택 브라우저 8개 PASS 및 2개 skip. 실제 Beta base에서는 4개 PASS 및 기존 2개 skip. 격리 테스트에서만 로컬 모듈 URL에 Beta prefix를 사용했다. 기존 root URL의 404는 초기 로그에 보존했다.
- 기존 PO 원본 사진은 확보하지 못해 원본 UAT **UNVERIFIED**다. 제품 Gallery의 공개 재현 사진, Matte, 심도와 함께 합성 경계를 검증했다. [경량 광학 Gallery](aperture-reconstruction-gallery/README.md)
- 전체 PNG, lossless diff, GPU 원시 query, 선형 ROI와 PSF, 검증 로그 및 매니페스트는 별도 Engineering Artifact로 제공한다. Tag `engineering-wo-hf-06.1.3`는 검증 SHA `3ea6f64035dc4fac4886469ee97dfd0dafbc7a55`를 가리킨다. 신규 ZIP 38,493,833 bytes, SHA-256 `6a1182f44e53807c84deece2087e982eb112e7c7159b006f292f94d14b24ce13`. ZIP CRC와 355개 항목을 검사했고, 인증 없는 다운로드의 바이트와 SHA-256은 로컬 원본 및 GitHub 기록과 일치했다. 첫 생성 요청의 HTTP 500 이후 기존 Draft에 두 번째 시도로 업로드했다. Engineering Pre-release 공개 상태, 운영 Latest 미지정 및 배포 Workflow 0건을 확인했다. [HF-06.1.3 ZIP](https://github.com/HyangDan2/AGPilot0007/releases/download/engineering-wo-hf-06.1.3/AGPilot0007_WO-HF-06.1.3_Optical-Gallery_3ea6f64.zip) · [Engineering Pre-release](https://github.com/HyangDan2/AGPilot0007/releases/tag/engineering-wo-hf-06.1.3)
- 복구한 HF-06.1.2 ZIP은 별도 Asset이다. 검증 SHA `f9382bb005ab4b3fbe782a7ed7323e065d2f6081`, 34,380,178 bytes, SHA-256 `958176d32e4b15aef61995c5e413526e3ae040c4f3b03133291926ce2590c8a9`. 인증 없는 다운로드와 로컬 원본이 일치했다. [HF-06.1.2 ZIP](https://github.com/HyangDan2/AGPilot0007/releases/download/engineering-wo-hf-06.1.3/AGPilot0007_HF-06.1.2_Optical-Gallery_f9382bb.zip)
- Beta/Main 병합, 운영 배포, HF‑06.2 착수는 수행하지 않았다. PO 최종 리뷰에서 공식 계측 개정 여부와 남은 G06/G07을 검토한다. **PO 인수 PENDING.**
