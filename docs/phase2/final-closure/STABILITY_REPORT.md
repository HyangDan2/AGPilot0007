# 안정성 보고서

## C04 복구 및 리소스

GPU 미지원이나 컨텍스트 손실이 생기면 Preview는 기존 안내와 복구 경로를 유지한다. Export에는 광학 처리 성공 여부를 확인해 누락된 렌더나 손실된 컨텍스트의 빈 프레임이 산출물로 저장되지 않도록 했다. 실패 후 동일 설정으로 재실행할 수 있으며 원본과 편집 Recipe를 수정하지 않는다. 타일 렌더 초기화 실패도 리소스 정리 구간에 포함했다. 폐기한 렌더러의 컨텍스트 이벤트 구독을 해제하고, 이벤트가 오기 전 실제 WebGL 손실도 확인한다.

Apple M1에서 서로 다른 크기 10회의 Lens ON/OFF 반복 후 계측한 OFF 상태의 live 텍스처/프레임버퍼/프로그램은 3/0/2로 일정했다. destroy 후 0/0/0이었다. GPU 오류와 광학 폴백 0건이다. 이 수는 새로 계측된 핸들에 해당하며 GPU 전체 메모리 카운터는 없다. Context Loss/Restore 및 RGBA16F 타깃 실패 주입 후 Preview와 Export 재시도는 브라우저에서 검증했다.

동일 Apple M1의 Pixel 7 에뮬레이션에서 동일 사진으로 U2-Netp 4회와 Depth Anything V2 Small 2회를 엔진별 실행했다. U2-Netp의 연속 2·3회 session setup은 0 ms였고 Depth로 전환했다가 돌아오면 세션이 다시 생성됐다. 후보에서 모델 초기화·실행의 첫 wall time은 각각 3.174초와 2.125초, 동일 세션의 후속 Depth는 0.500초였다. 실행 순서와 초기화·GPU/CPU 혼용 영향이 있어 성능 향상률을 주장하지 않는다. `runtime-measurements.json`에 개별 실행과 JS 힙 표본을 기록했다. 실기기 추론·메모리 및 브라우저 워커/VRAM의 실제 peak는 UNVERIFIED다.

## 하드웨어와 고해상도 Export

동결 G10 행렬의 12개 경로를 Apple M1 Metal에서 B0 `db6ee33`과 같은 기기·레시피로 교대 실행했다. 각 버전과 조건에서 72개, 공식 전체 1,728개를 얻었고 제외 0개다. Median 최대 증가율은 −1.16%였고, P95는 Depth+Plate Odd에서 3.346→4.106 ms(+22.73%)였다. 해당 행의 Median은 −4.06%였다. 최종 공식 재검증은 **FAIL**이다. 선행 체크포인트의 최악 P95 +13.85%는 별도 기록에 보존한다. 최종 구간 표본에서 Odd Custom Mip 0.935~3.722 ms 및 Plate 2.500~5.293 ms의 변동이 관측됐다. 별도 stage query를 합산하거나 단일 패스에 꼬리 지연을 단정하지 않았다.

보존된 실사진 심도를 실제 Hybrid Planner에 통과한 추가 144개 표본에서는 Frozen 대비 GPU Median 2.168→2.724 ms(+25.63%), P95 2.863→3.408 ms(+19.00%)였다. 이 추가 조건으로 공식 행렬을 대체하지 않았다. `hardware-final/`, `hardware-hybrid/`에 raw query와 측정 조건이 있다.

타일 crop을 전체 프레임의 mip 격자에 맞췄다. 새 RG32F depth 저장을 타일 예산에 반영했다. 3072×2048, 54 Tap에서 최대/경계 차이를 6/6 LSB에서 1/1 LSB로 낮췄다. 최종 샘플에서 direct 183 ms, tiled 923 ms였고 1 LSB 초과는 0개다. 3073×2049 Export는 파일 출력을 완료했지만 3 LSB 경계 차이가 남아 동결 기준 ≤1 LSB를 충족하지 못했다. 홀수 프레임의 area mip partition과 개별 crop의 partition이 다르다. 홀수·짝수 원시 결과와 lossless diff는 `product/`, `product-odd/`에 있다. JS 힙 스냅샷은 약 389~394 MB이며 전체 GPU·WASM peak로 사용할 수 없다.

복합 Local Mask가 활성화된 지원 한도 외 Export는 기존 계약대로 사유와 함께 거부한다. 광학만 적용된 높은 해상도 출력과 RAW 무광학 Export는 다른 경로다.
