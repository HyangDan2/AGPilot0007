# ADR-01 — 국소 마스크 스테이지의 처리 순서와 좌표계 (WO-HF-04)

상태: 채택 · 2026-12-05 · Phase 1 (Subject/Background/Color/Luminance/Brush)

## 결정

1. **마스크는 `source` NIS(사진을 찍은 그 좌표계)에 저장하고, 그리드 단위로 계산한다.**
   마스크 그리드는 짧은 변 384 px(`MASK_GRID_SHORT_SIDE`)로 사진 해상도와 분리한다.
   프리뷰·Export는 같은 그리드를 각자 해상도로 업스케일해서 읽는다.
2. **화소에서 유도된 마스크(Subject/Background/Color/Luminance)는 렌더 프레임이 아니라
   원본 화소를 기준으로 평가한다.** Color Range·Luminance Range는 원본 sRGB 화소를,
   Subject/Background는 이미 만들어져 있는 자동 마테를 `frameProjection`(output → source)
   역매핑으로 읽는다. 그래서 Guided Upright·Crop·Zoom·Pan이 걸려도 마스크가 같은
   피사체·같은 색에 붙어 있고, 전역/국소 보정이 바뀌어도 선택이 연쇄적으로 변하지 않는다.
3. **합성 순서는 실제 파이프라인 순서를 따른다:**

   ```
   source stage (Geometry·Optical 워프)  →  Global Film / Color Lab  →  Local Adjustment  →  Detail  →  Lens Blur(PSF)
   ```

   브리프의 표기는 `Global Film → Local Adjustment → Geometry → PSF`였지만, 이 저장소는
   HF-03에서 기하·광학 워프를 **source stage**(색 처리 이전)로 고정했고 프리뷰·전체
   Export·타일 Export가 같은 행렬을 쓰도록 계약을 잡았다. 워프를 PSF 뒤로 옮기면 합성된
   전해상도 프레임을 다시 워프하는 2차 패스가 필요하고, 마테·타일 좌표 규약까지 다시
   설계해야 한다(HF-03 UAT 문서의 같은 판단). **정합성 요구는 순서가 아니라 좌표계로
   해결했다**: 마스크·마테·깊이는 모두 output→source 투영을 거쳐 교정 프레임에서 읽힌다.
4. **레이어 하나 = 마스크 하나 + 보정값 하나**이고, 레이어 안의 소스들은
   `add / subtract / intersect`로 접힌 뒤 `invert` → `feather` 순서로 마무리된다.
   레이어 순서가 곧 렌더 그룹 순서이며 최대 8개(텍스처 유닛 예산)다.

## 근거

- **재사용**: 기존 CP3 로컬 스테이지(`LocalStagePlan`, GLSL `q02_local_stage`, uniform 바인딩,
  `localStageTextureBudget`)를 그대로 쓴다. 마스크 레이어는 "그룹 하나 = 커버리지 캔버스 하나"로
  매핑되므로 셰이더·렌더러 계약을 건드리지 않았다.
- **해상도 분리(WO-07)**: 커버리지를 렌더 해상도에서 매 프레임 다시 계산하면 프리뷰와
  Export의 결과가 해상도에 따라 달라지고, 슬라이더를 움직일 때마다 마스크를 다시 래스터화한다.
  그리드에서 한 번 계산하고 업스케일하면 비용은 사진 크기와 무관하고, 프리뷰/Export는 같은
  버퍼의 같은 보간을 본다(WO-08).
- **원본 고정 색상**: 처음에는 보정된(색 처리 이후) 화소로 색 거리를 계산했지만, 그러면
  노출을 조금 올릴 때마다 선택 영역이 따라 움직였다(부분 보정의 연쇄). 원본 화소 기준으로
  바꾸면서 선택이 고정되고, 스포이드 샘플도 "화면에 보이는 색"이 아니라 "원본 색"이라는
  일관된 의미를 갖는다.
- **자동 마테 재사용**: Select Subject는 `maskUiStore.matteAlpha`를 그대로 쓴다. 유효한
  마테가 있으면 재추론하지 않고, 없을 때만 `ensureSubjectMatte()`가 한 번 돌린다.
  Lens Blur의 보호 스트로크(`lensBlur.matteAdd/matteErase`)는 읽지도 쓰지도 않는다.

## 결과

- 마스크 상태는 `editorStore.maskLayers`가 소유하고, 편집 세션(begin/commit/cancel),
  레시피 스키마 12, 워크스페이스 세션 복원이 모두 그 값을 읽는다.
- `prepareExportImage`는 마스크 레이어가 활성일 때 타일 렌더 경로를 쓰지 않는다
  (타일은 프레임 전역 효과를 재샘플할 수 없다). 기존 `localAdjustments`와 같은 규칙이다.
- 렌더 타깃 할당이 활성 텍스처 유닛에 텍스처를 바인딩하던 문제를 함께 고쳤다
  (`RenderTarget.ensure`). 이 버그 때문에 Lens Blur가 켜지면 마스크 텍스처가 빈 텍스처로
  교체되어 국소 보정이 사라졌다(UAT-E에서 발견).

## 대안과 기각 이유

- **Alpha 버퍼를 레시피에 저장**: 384²²(세로/가로) float 버퍼는 사진당 수 MB이고, 좌표계가
  바뀌면 무효가 된다. 소스(색 샘플·휘도 대역·스트로크·마테 참조)만 저장하고 다시 계산한다.
- **GrabCut/Rectangle/Semantic Segmentation**: WO-HF-04.2/.3 범위라 이번 Phase에서 제외했다.
- **OpenCV.js 도입**: 신규 의존성 금지 조건. 필요한 연산(거리·블러·래스터화)은 순수
  TypeScript로 구현했다.
