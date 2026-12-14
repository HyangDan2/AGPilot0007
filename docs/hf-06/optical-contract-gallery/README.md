# HF-06.1.1 합성 검증 갤러리

수치 검증 코드 `219fc1bdbfc23a0672310667fff44d99c261f81c`. 합성 입력의 경량 PNG만 이 디렉터리에 둔다. 실사진, 원본 픽셀 크기의 비교 이미지, 인코딩 전 float 샘플 및 전체 측정치는 별도 ZIP에 있다.

## 엔지니어링 이력

다음 네 판의 순서는 모두 상단 Original / HF‑05 / HF‑06.1, 하단 HF‑06.1.1 / 강제 Custom / 렌즈 OFF 대비 차이의 절댓값이다. 256×192 출력을 192×144로 축소했다. HF‑06.1의 검은 영역은 해당 역사 버전의 실제 출력이다.

- [반복 격자](grid.png)
- [Subject 격자와 피사체 합성](subject-grid.png)
- [Depth 격자](depth-grid.png)
- [적색 피사체와 녹색 배경](red-green-subject.png)

## 선형광과 Bokeh

- [G08 선형광 비교](linear-grid.png). 상단 256-tap Reference / Prefilter OFF, 하단 Prefilter ON / Reference 대비 선형 RGB 절댓값 ×4. 첫 세 칸은 표시용 sRGB 인코딩을 적용했다. ROI는 원래 픽셀 크기다.
- [흑백 에너지](linear-energy.png). 행은 짝수 Scene, 짝수 Plate, 홀수 Scene. 열은 Original / 기본 경로 / 강제 Custom이다.
- [PSF 분포](psf-distribution.png). 5/6/8/9 blade 조리개 순이며 배경은 면적 적분 조리개, 점은 실제 Golden Angle 위치다.
- [Impulse와 Aperture Bokeh](bokeh-impulses.png). 행은 5/6/8/9 blade. 열은 면적 적분 Reference / HF‑05 / HF‑06.1 / HF‑06.1.1. 제품 출력은 가시화를 위해 sRGB 코드값 ×32를 적용했다.
