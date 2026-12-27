# Phase 2 Final Scorecard

C01의 정량 기준과 기존 HF 계약을 적용했다. 실기기와 대체 원본의 구분은 각 항목에 표시했다.

| Gate | 판정 | 증거 |
| --- | --- | --- |
| P2-G01 Baseline / Branch Integrity | PASS | 동결 Main, Beta, HF validated SHA 및 HF HEAD 확인. 지정 브랜치에서 통합 tree 검증. |
| P2-G02 Frozen Architecture | PASS | Local-first, WebGL2, 비파괴 Recipe, 기존 모델 및 PSF, CoC footprint 0.50, Preview 32 / Export 64, RGBA16F. |
| P2-G03 Depth / CoC | PASS | 등심도에서 Matte와 무관하게 같은 CoC. 정규화 Preview/Export 오차 ≤10⁻⁶. |
| P2-G04 Focus / Brush / Override | PASS | 초점 대역 sweep, 연속성, 레거시 Depth Brush 우선순위 및 타일 CoC 일치. |
| P2-G05 Occlusion-aware Compositing | PASS | 포화 CoC에서 가림 재현. 먼 픽셀의 적색 164→0, 기존 Plate/Matte 경로와 가변 유효도 회귀 유지. |
| P2-G06 Boundary Quality | FAIL | 얇은 구조와 부분 투명 합성 대조 통과. 대체 사진에서 일부 잎·가지의 경계 단차가 남았고 원본 팔꿈치·허리 UAT는 UNVERIFIED. |
| P2-G07 AI / GPU Resource Stability | FAIL | 공식 GPU P95 +22.73%로 +15% 초과. 실기기 메모리·장시간 반복은 별도 UNVERIFIED. |
| P2-G08 Context Recovery | PASS | 하드웨어 컨텍스트 손실·복구와 광학 타깃 실패 후 Export 재시도 확인. |
| P2-G09 High-resolution Export | FAIL | 3072×2048 타일 최대 1 LSB. 3073×2049 타일 최대 3 LSB로 1 LSB 기준 초과. |
| P2-G10 Preview / Export Parity | FAIL | 고정 CoC·표준 크기·기하학 검사 통과. 홀수 고해상도 Export의 타일/전체 경로 차이가 남았다. |
| P2-G11 Existing Product Regression | PASS | 제품 회귀와 개별 재검증. 표준 사진 Guided Upright·Local Mask 복원, RAW 24 MP, 회전 Batch, Recipe 및 Video smoke. 실기기 범위는 P2-G07 참조. |
| P2-G12 Build / Beta Dry-run | PASS | Type Check, Production/Beta 빌드, 격리 tree 일치 및 Beta PWA smoke. |
| P2-G13 Evidence / Closure | PASS | 보고서 8종과 로컬 Engineering ZIP의 CRC 및 SHA-256 확인. |

기존 HF-06.1의 **G06 64.39% FAIL**과 **G07 +1150% FAIL**은 위 P2 Gate와 별개로 유지한다. 공식 G10 하드웨어 상세는 [안정성 보고서](STABILITY_REPORT.md)에 있다.
