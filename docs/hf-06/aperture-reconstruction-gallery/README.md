# HF-06.1.3 Optical Gallery

아래 PSF와 지지 영역은 반경 14px, 6 blade, 0° 대표 케이스의 진단 래스터다. 전체 Product Renderer의 Source/B0/B1/B2 비교와 실제 사진, Matte/Depth 경계, Native/Custom 및 Preview/Export 차이는 Engineering ZIP의 `gallery/`에 있다. B1/B2 대표 8개 고정 비교 프레임은 RGB가 일치했다. B0의 일부 Matte/Plate 경로는 어둡게 출력되므로 원시 PNG와 세대별 매니페스트를 함께 제공한다. [Engineering Report](../WO-HF-06.1.3-aperture-reconstruction.md)

| 이미지 | 왼쪽부터 |
| --- | --- |
| PSF | R1 면적 적분, R3 밀집 적분, R2 256 Tap, 정확 적분 오라클, Voronoi 사각형, 균일 스트립, 림 스트립 |
| 반최대 경계 | Aperture, R1, 정확 적분 오라클, Voronoi 사각형, 균일 스트립, 림 스트립. 청록색은 외부와 맞닿은 반최대 픽셀 |
| 지지 영역 | 조리개에 맞춰 자른 셀, 축 정렬 셀 경계, 림을 세분화한 스트립 |
| GPU 분포 | B0와 B2의 각 72개 warm frame. 짧은 세로 표시는 Median, 긴 표시는 P95 |

![PSF 비교](psf-compare-2x.png)

![반최대 경계](half-peak-contours-2x.png)

![후보 지지 영역](reconstruction-supports.png)

![Apple M1 GPU 분포](frame-time-distribution.png)
