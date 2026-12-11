# 열린 Gate와 이관 항목

| 항목 | 상태 | 영향 |
| --- | --- | --- |
| HF-06.1 G06 | FAIL | 공식 Bokeh 직경 오차 64.39%. |
| HF-06.1 G07 | FAIL | 공식 경계 폭 +1150%. |
| Aperture-aware PSF | NO-GO | GPU Tap 상한 내 비직사각형 셀 적분 및 가중 reconstruction 미입증. |
| P2 실사진 경계 | 미완료 | 가린 배경과 추정 심도 외곽 때문에 잎·가지 경계의 색과 윤곽 단차가 남는다. |
| 홀수 고해상도 타일 | FAIL | 3073×2049에서 ±1 LSB 기준 초과. 원본 및 편집 데이터는 유지된다. |
| PO 원본 UAT | UNVERIFIED | 원본 인물·의자·팔꿈치·허리 입력을 확보하지 못했다. |
| 최종 하드웨어 GPU | FAIL | 공식 Depth+Plate Odd P95 +22.73%. 별도 실사진 Hybrid Median +25.63% 및 P95 +19.00%. |
| 모바일 실기기 | UNVERIFIED | 에뮬레이션은 실제 모바일 OS·GPU·메모리 한도와 사진 저장을 입증하지 않는다. |

정확 aperture 재구성, 비등방 지지, 림/내부 Multi-LOD, 다중 패스 Polygon 및 Highlight Hybrid는 연구 기록에 남긴다. 홀수 프레임에 대한 전역 분할 정합, 실기기·RAW·메모리 전체 행렬은 후속 PO 결정에 따른다. 해당 판정을 면제하거나 기존 공식 광학 FAIL을 소급 변경하지 않았다.
