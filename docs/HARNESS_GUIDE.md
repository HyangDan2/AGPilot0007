# Film Studio 개발·검증 하네스

상태: 현재 저장소에서 확인한 작업 절차 · 2026-11-27 · Q01 단독 소유

## 1. 범위와 제품 계약

이 가이드는 AGPilot0007 Film Studio의 소스, 검사, GitHub Pages 배포를 다룬다. 사용자 지시가 우선한다. 앱은 WebGL2로 사진을 브라우저 안에서 처리하며, 사진 원본을 서버로 보내지 않는다. 사용자 레시피는 브라우저의 IndexedDB에 저장한다. 새로운 네트워크 전송, 분석 수집, 서버 기능은 명시적 제품 요구가 있을 때 설계한다.

`src/`는 앱·색 처리 엔진·UI, `public/`은 공개 정적 자산과 LUT, `tools/`는 자산 생성 도구, `tests/`는 단위·브라우저 검사를 소유한다. `dist/`는 빌드 산출물이며 Git에서 제외한다. `research/`는 원본 연구 자료를 담는 로컬 폴더로 Git에서 제외한다.

## 2. 작업 순서

1. `README.md`, 이 문서, 변경 대상 파일과 관련 문서를 읽고 `git status --short`로 기존 변경을 확인한다.
2. 변경 목적, 영향받는 경로, 완료 조건을 정한다. 필요한 부분만 수정한다.
3. 관련 검사를 실행하고 결과를 확인한다. 화면·색·내보내기 변경은 실제 이미지를 눈으로 확인한다.
4. 명령·구조·동작·배포 방식이 달라졌다면 문서를 함께 갱신한다.
5. 수정 파일, 실행한 검사와 결과, 남은 미검증 항목, Git·배포 상태를 구분해 보고한다.

## 3. 현재 실행 가능한 명령

Node.js 22와 npm lockfile을 기준으로 `npm ci`를 사용한다. LUT 생성에는 Python과 `numpy`, `scipy`, `pillow`가 필요하며 CI는 Python 3.11을 사용한다.

| 명령 | 역할 |
| --- | --- |
| `npm run dev` | Vite 개발 서버 (기본 5173) |
| `npm test` | Vitest 단위 검사 (`tests/q04Perf.test.ts` 제외) |
| `npm run test:perf` | Q04 성능 검사 직렬 실행 (`vitest.perf.config.ts`, 단일 워커) |
| `npm run test:all` | `npm test` 후 `npm run test:perf` 순차 실행 |
| `npm run build` | TypeScript 검사와 Vite 정적 빌드 |
| `npm run test:e2e` | Playwright 브라우저 검사; 설정이 개발 서버를 시작함 |
| `npm run generate-luts` | Python 도구로 LUT 재생성; 생성 파일 차이를 검토해야 함 |
| `npm run preview` | 빌드 산출물 로컬 미리보기 |

현재 `verify`, `lint`, 별도 `typecheck` 명령은 없다. `npm run build`에 TypeScript 검사가 포함된다. Playwright 실행에는 해당 브라우저 바이너리가 설치되어 있어야 한다.

## 4. 변경별 검증

| 변경 | 최소 확인 |
| --- | --- |
| 색 과학·톤 커브·LUT·필름 프로필 | 관련 Vitest, `npm run build`, 대표 사진의 전후 색감·피부·하이라이트·암부 확인. LUT 생성 시 수치·파일 차이 검토 |
| 화면·반응형·제스처·탐색 | 관련 Playwright, 데스크톱과 모바일 화면을 직접 확인. 잘림·가로 넘침·초점·콘솔 오류 확인 |
| 이미지 디코딩·내보내기·공유 | 관련 단위·E2E 검사, 결과 파일의 크기·형식·화질 확인. 실제 iOS/Android 공유·사진 앱 저장은 실기기에서 따로 확인 |
| PWA·경로·배포 설정 | `npm run build`, `/AGPilot0007/` 경로에서 HTML·JS·CSS·LUT·썸네일·아이콘 요청 및 오프라인 재방문 확인 |
| 문서만 변경 | 링크·경로·명령과 현재 파일의 일치 여부 확인. 실행하지 않은 앱 검사는 기록하지 않음 |

WebGL 시각 품질은 테스트 통과만으로 판정하지 않는다. 브라우저 에뮬레이션은 실기기 사진 저장이나 GPU 동작을 증명하지 않는다. `docs/VALIDATION.md`의 과거 검사 수치는 해당 시점의 기록이며 현재 변경의 통과 증거로 재사용하지 않는다.

## 5. GitHub Pages와 공개 확인

`.github/workflows/deploy.yml`은 `main` push 또는 수동 실행에서 Python 의존성 설치 → LUT 생성 → `npm test` → `npm run build` → `dist/` 업로드 → GitHub Pages 배포를 수행한다. 현재 CI에는 Playwright E2E가 없다. `vite.config.ts`는 GitHub Actions에서 base를 `/AGPilot0007/`, 그 밖에서는 `./`로 설정한다.

로컬 빌드, CI 성공, Pages 게시, 공개 화면 정상 동작은 서로 다른 결과다. 게시 후에는 `https://hyangdan2.github.io/AGPilot0007/`에서 홈과 주요 자산, 사진 편집, 내보내기를 확인하고 실제 확인한 범위만 보고한다. PWA 서비스 워커의 이전 캐시가 새 빌드를 가릴 수 있으므로 업데이트·새로고침 동작을 살핀다.

## 6. 실패와 완료 기록

기밀 조사, 외부 원본과의 대응표, 평가 계획·리포트 및 증거는 Git 제외 폴더 `.private/`에서만 관리한다. `git add -f`로 포함하거나 공개 문서·정적 자산에 내용을 복제하지 않는다. 커밋 전 `git ls-files .private` 결과가 비어 있는지 확인한다. 이미 커밋된 자료는 ignore 추가만으로 이력에서 사라지지 않는다.

Vite 개발 서버도 `.private/` 파일 접근을 거부하고 해당 폴더와 `research/`의 변경 감시를 제외한다. 기밀 자료를 앱 코드에서 import하지 않는다.

오른쪽 숫자값 버튼의 클릭·탭은 해당 항목만 `ADJUSTMENT_DEFINITIONS`의 기본값으로 되돌린다. 슬라이더에는 더블클릭 초기화를 연결하지 않는다. 숫자 버튼은 기존 숫자 표시 크기를 유지하고 추가 높이·여백을 두지 않으며, 키보드로도 실행할 수 있다. 레시피 관리 창은 목록·알림에 의해 위치가 이동하지 않도록 높이와 알림 영역을 유지하고 목록 내부를 스크롤한다. 관련 회귀 검사는 `npx playwright test tests/e2e/adjustment-recipe.spec.ts`로 실행한다.

실패하면 재현 입력 사진, 브라우저·화면 크기, 명령, 오류, 관련 스크린샷이나 trace를 보존하고 원인을 수정한 뒤 해당 검사를 다시 실행한다. 검사를 약화하거나 기준 이미지를 무작정 교체해 실패를 숨기지 않는다.

완료 보고에는 변경 목적과 파일, 실제 실행한 명령과 결과, 수동으로 확인한 화면·이미지·기기, 커밋·push 여부, 게시 여부와 공개 URL 확인, 남은 문제를 적는다. 일시적인 실행 결과는 답변이나 작업 기록에 남기고, 장기적인 제품 제약과 절차 변경만 이 가이드에 반영한다.


## 2026-11-12 조정 시트와 마가린 컬렉션

- 모바일 조정 시트는 fixed 오버레이이며 열기·닫기로 사진 컨테이너 크기나 zoom/pan이 바뀌지 않아야 한다. 다른 버튼을 제외한 헤더 전체 클릭·탭·닫기·Escape·헤더 아래 방향 드래그, 가로 화면과 키보드 조작을 확인한다.
- FS-009 다음 MARGARINE을 처음 선택하면 마지막 독자 프리셋을 적용하고, 선택 상태에서 다시 누르면 검색·분류 가능한 모달을 연다. 공개 데이터는 `src/presets/margarine.ts`에서 관리한다.
- 기존 FilmId와 preset ID는 별개다. 레시피 스키마 1에 선택적 presetId/presetVersion을 보존하며, 기존 레시피도 가져올 수 있어야 한다. Undo/Redo는 보정값·기반 필름·프리셋을 함께 복원한다.
- 관련 검증: `npm test`, `npx playwright test tests/e2e/margarine.spec.ts tests/e2e/adjustment-recipe.spec.ts`, `npm run build`. 파이프라인·저장 변경은 기존 내보내기·탐색·렌더링 검사도 실행한다.
- 기밀 조사·원본 대응·색감 평가 리포트는 `.private/`에만 기록하며 공개 데이터/문서에 복제하지 않는다.

- 접힌 조정 메뉴에는 위쪽, 열린 패널에는 아래쪽 셰브론을 표시한다. 숫자 버튼은 hover·키보드 focus 툴팁과 패널 도움말로 단일 항목 초기화를 안내한다. 숫자 버튼 크기와 슬라이더 사이 간격은 유지한다. 모바일 도움말은 슬라이더 스크롤 영역 아래 패널 맨 하단에 표시한다.
- 단위 검사 수집에서도 `.private/`를 제외하여 로컬 배포 확인용 Playwright 파일이 Vitest에 섞이지 않게 한다.

## Beta 브랜치와 빌드

- `beta`는 실험 기능 작업 브랜치다. `npm run dev:beta`, `npm run build:beta`, `npm run preview:beta`는 `/AGPilot0007/beta/`를 사용한다. 베타 산출물은 Git 제외 `dist-beta/`에 저장한다. CI의 `GITHUB_REF_NAME=beta`도 베타 경로를 선택한다.
- 베타 PWA는 별도 이름·scope·start_url·캐시 ID를 사용한다. 운영 서비스 워커 설정에는 beta 경로의 navigation fallback 제외 규칙을 둔다. 운영에 해당 설정을 반영하기 전에는 기존 서비스 워커가 beta 탐색을 가로챌 수 있다.
- `.github/workflows/beta.yml`은 beta push 시 LUT 생성·단위 검사·베타 빌드 후 마지막 성공 main 배포 산출물과 합쳐 Pages에 게시한다. 운영 소스 브랜치를 병합하지 않는다. `tools/deployment/fetch-production.mjs`는 main 배포 artifact를 우선 사용하고, 없으면 90일 보관 snapshot 중 main SHA가 일치하는 것을 쓴다. main이 문서만 바뀌어 SHA가 다르더라도 빌드 입력(`src`, `public`, `index.html`, `vite.config.ts`, `package.json`, `package-lock.json`, `tsconfig*.json`)이 동일한 snapshot은 같은 운영 빌드로 인정한다. 해당 snapshot이 없으면 배포를 중단한다.
- `tools/deployment/assemble-pages.mjs`는 운영 루트와 beta 하위 폴더를 `.pages-site/`에 합친다. 운영 파일은 sw.js를 제외하고 바이트 일치를 검사한다. 운영 SW에는 beta navigation fallback 제외와 기존 캐시 방문자를 beta로 재탐색하는 activate handler를 추가하고, beta 캐시까지 매칭하는 구형 Workbox 전역 캐시 정리는 우회한다. 운영 precache의 revision 정리는 유지된다. beta를 단독 배포하지 않는다. 두 워크플로는 pages concurrency로 직렬화한다. main용 워크플로도 최신 성공 beta artifact를 포함하도록 준비되어 있으며 main 반영은 사용자 승인 후 수행한다.
- 같은 origin의 IndexedDB는 경로로 격리되지 않는다. beta 레시피는 별도 `hd2lab_film_studio_beta_recipes_v1` 키를 사용하여 운영 레시피와 분리한다.

## RETRO 90 / Date Imprint (beta)

- 기존 개별 Film 목록은 9종을 유지한다. MARGARINE 뒤 Filter Set 카드는 즉시 모달을 열고 `01 Old School Film` 선택 시 FS-010 RETRO 90의 전체 보정값과 기본 광학 효과를 적용한다. `src/films/retro90.ts`와 `public/luts/FS-010_RETRO90.cube`가 신규 프로필이다.
- 카메라 버튼은 공용으로 배치한다. 모든 필터에서 날짜 인화와 Filter Set 스타일 선택을 제공한다. `FilmProfile.cameraEffects`는 추가 광학 효과의 지원 범위를 선언하며 현재 RETRO 90만 Glow/Halation/Softness를 지원한다. 날짜는 기본 OFF, 날짜 입력·Today·EXIF 선택 후 ON으로 켠다. EXIF는 파일의 DateTimeOriginal만 로컬 파싱하며 임의의 날짜로 대체하지 않는다. 기록된 달력 날짜를 보존한다. 사진 교체 시 EXIF 소스 날짜는 새 사진에 맞추고 날짜가 없으면 OFF로 전환한다.
- 필름 변경은 날짜·광학 효과 설정값을 보존한다. 날짜는 모든 필터에 적용하며 광학 효과는 지원 필터에서만 적용한다. 필터 전환·Undo/Redo·레시피 적용 시 전용 설정창을 닫고, RETRO 90으로 돌아오면 보존한 설정을 사용한다. 보정 Reset은 날짜를 유지한다. Camera Effects Reset은 날짜와 광학 효과를 초기화한다. Undo/Redo는 색·필름·날짜·광학 효과를 함께 복원하며, 새 사진은 현재 설정으로 이력을 새로 시작한다.
- 날짜는 자체 7세그먼트 Canvas 벡터를 작은 투명 텍스처로 생성해 공통 WebGL 렌더러에서 필름 처리 후 합성한다. 사진 좌표·짧은 변 비율로 크기·여백·발광을 계산하고 프리뷰/내보내기에 동일하게 적용한다. 원본 보기에는 숨기고 Split은 보정 영역에만 합성한다. 설정·출력 크기가 같으면 텍스처를 재사용한다.
- Glow/Halation/Softness는 0이면 우회한다. Standard는 주변 4샘플, High는 8샘플을 사용하며 추가 전체 해상도 버퍼/다중 패스를 할당하지 않는다. 고해상도 및 실기기 성능을 브라우저 에뮬레이션 수치로 보장하지 않는다.
- 현재 레시피 스키마는 7이며 camera와 curves 설정을 저장한다. 스키마 1·2·3·4·5·6도 읽으며 누락된 camera는 날짜 OFF·추가 효과 0, curves는 대각선을 채운다. 미래 버전과 잘못된 활성 날짜는 가져오기 오류로 처리한다. 기존 마가린 메타데이터는 유지한다.
- FS-010만 생성: `npm run generate-luts -- --only FS-010`. 기존 LUT 변경은 승인 없이 허용하지 않으며 생성 전후 해시를 비교한다.
- 필수 검증: `npm test`, `npx playwright test`, `npm run build:beta`, 운영 base 빌드. 신규 `tests/e2e/retro90.spec.ts`는 로컬 EXIF fixture, 날짜 UI/레시피/실제 PNG 출력, JPEG/PNG 렌더 일치·원본/Split·Context Loss 복구를 확인한다. 색/성능 비교와 증거는 `.private/`에만 둔다.

- 공개 beta 배포는 승인된 동작이다. GitHub Pages 환경의 main/beta 브랜치 허용 정책을 유지하며, 운영 기능 변경의 main 병합 승인은 별개다. 게시 후 새 방문자와 기존 운영 SW 캐시 방문자, 두 경로의 사진 편집·내보내기·오프라인 동작을 각각 확인한다.

- main에는 통합 배포 워크플로가 병합되어 운영 배포 시 최신 성공 beta 산출물을 보존한다. beta 배포는 승인된 운영 snapshot과 최신 beta를 함께 게시한다.

- 카메라 효과 허용 조건은 `src/films/cameraEffects.ts`에서 공유한다. 미리보기와 내보내기 모두 실제 필터 ID를 공통 WebGL 렌더러에 전달한다. 렌더러/내보내기 API에서 필터 ID가 없으면 날짜·광학 효과를 모두 OFF로 취급한다. 알려진 필터에서는 날짜를 공통 지원하며 광학 효과는 프로필 지원 범위로 제한한다. 저장된 레시피의 camera 값이 활성화되어 있어도 이 제한을 우회하지 못한다.


## 사용자 톤 커브와 히스토그램 (beta)

- 조정 타이틀 옆 아이콘 순서는 Tone Curve → Camera Effects다. 모바일은 접힌 조정 바에서도 접근하며 커브를 열면 조정 시트를 내린다. 태블릿의 떠 있는 조정 패널도 커브를 열 때 닫아 그래프를 가리지 않는다.
- 커브 그래프는 사진 workspace 내부의 오버레이다. 열기/닫기로 사진 크기와 zoom/pan이 바뀌면 안 된다. 커브 그래프는 사진 workspace 중앙에 배경·블러 없이 투명하게 표시한다. W/R/G/B 도구줄은 데스크톱 필터 목록과 모바일 필터 캐러셀 위치에 absolute 오버레이로 표시한다. W는 전체 RGB이며 개별 채널과 독립적으로 저장된다.
- 점 추가·포인터 드래그·입출력 0~255·선택점 삭제·키보드 방향키(Shift 10단위)를 지원한다. 양 끝점도 x/y를 조절할 수 있으며 모든 점은 교차하지 않으며 채널당 최대 16점이다. Reset 아이콘은 선택 채널만, 전체 커브 초기화는 4채널을 초기화한다. Reset All도 커브를 초기화한다. 한 드래그는 Undo 한 단계다.
- 기본 대각선은 shader에서 우회해 기존 색 처리 결과를 보존한다. 기존 MIT 고지된 보간 함수를 사용해 1024×1 RGBA32F 텍스처(16KiB)를 생성하며 float 선형 필터 확장 없이 texelFetch 보간을 사용한다. 커브는 필름 LUT 혼합 후, Saturation/공간 효과/날짜 합성 전에 적용한다. Preview와 Export는 동일 curves 값을 전달한다.
- Whites/Blacks는 -100~100 기본 0이며 LUT 전 sRGB 끝부분에 부드러운 보정을 적용한다. Adobe 수치 대응이나 RAW 손실 정보 복원을 주장하지 않는다.
- 좌상단 W/R/G/B 히스토그램은 톤 커브가 활성화된 동안만 표시·샘플링한다. 현재 프리뷰 canvas를 최대 192×192로 샘플링해 64 bins로 집계한다. 최대 약 8Hz로 갱신하며 원본/Split 모드에서는 해당 프리뷰 분포다. UI와 히스토그램은 출력 사진에 포함하지 않는다.
- 신규 검사: `tests/userCurves.test.ts`, `tests/e2e/user-curves.spec.ts`. 기본값 출력, 채널 독립성, reset/undo, v1/v2 레시피 마이그레이션, PNG 일치/JPEG/원본/Split/Context Loss, 모바일 터치와 사진 지오메트리를 검증한다. 증거·평가 보고는 `.private/`에만 보관한다.
- `vite.config.ts`는 `THIRD_PARTY_NOTICES.md`를 배포 산출물 `THIRD_PARTY_NOTICES.txt`에 포함하며 PWA에도 캐시한다. 커브 수학과 자체 UI만 사용하며 Adobe 구현/프로필을 복제하지 않는다.

- Camera Effects 설정은 조정 슬라이더 패널 안에 렌더링하지 않는다. 사진 workspace 안의 별도 스크롤 오버레이로 표시하고 닫기·Escape를 지원한다. 모바일 조정 시트와 태블릿 조정 패널은 카메라 아이콘 실행 시에도 닫아 오버레이를 가리지 않는다. 톤 커브와 카메라 오버레이는 상호 배타적이며 어느 쪽도 사진 지오메트리를 변경하지 않는다.

- 톤 커브 끝점은 0~255 입력/출력을 드래그·숫자·키보드로 조절한다. 인접 점과 최소 1/1024 입력 간격을 유지한다. 끝점 바깥 구간은 해당 끝점 출력으로 고정하며 그래프/텍스처에 모두 표시한다. 입력 양 끝이 0/255이고 모든 점이 대각선 위인 경우만 중립 커브로 우회한다. 초기화는 [0,0]→[255,255]를 복원한다. 신규 레시피는 스키마 7로 저장하고 1~6도 읽는다.


## Color Lab (beta)

- 공용 아이콘 순서는 Color Lab → Tone Curve → Camera Effects다. 세 오버레이는 상호 배타적이며 활성화 시 모바일/태블릿 조정 패널을 닫는다. 색상 칩은 필터 영역 위, 설정은 사진 위 스크롤 패널로 표시한다. 사진 크기·zoom/pan은 유지한다.
- 기존 전체 채도는 Global Saturation으로 표시한다. 신규 믹서는8색(Red/Orange/Yellow/Green/Aqua/Blue/Purple/Magenta)의 H/S/L을 색상별·항목별·전체 보기에서 같은 데이터로 조절한다. 숫자 버튼은 해당 값 초기화, 정밀 입력은 접이식 숫자 필드다. 믹서 전체 초기화는 전체 채도를 바꾸지 않으며 Reset All은 믹서도 초기화한다.
- Color Focus는 사진의 믹서 적용 전 색을 최대8개 저장한다. H/S/L Shift, 각 성분 Range, 공통 Feather, 활성/삭제/초기화, Visualize Range를 지원한다. 회색·투명/사진 밖 영역은 선택하지 않고 안내한다. 같은 색은 사진 전체에서 바뀌며 공간 마스크 기능이 아니다.
- 처리 순서는 기존 기본보정/LUT/커브 → Spectrum/Color Focus → Global Saturation → 광학/질감 → 날짜다. 0값·비활성 믹서는 완전 우회한다. 색상 범위는 변환 전 기준색으로 고정하고 순환 Hue/부드러운 경계/저채도 보호를 사용한다. Luminance는 bounded HSL 밝기 이동이며 Adobe 수치와의 동일성을 주장하지 않는다.
- 스포이트·직접 조정 시작 때만 reference 렌더를 수행하여3×3 RGBA 픽셀을 읽고 즉시 일반 프레임을 복구한다. reference는 커브 후/믹서 전이며 전체 채도·광학/그레인·날짜·마스크·UI를 제외한다. canvas의 실제 화면 사각형을 사용해 zoom/pan 좌표를 역변환한다. 드래그 중 기준색/가중치는 고정하고 재샘플링하지 않는다.
- 직접 조정은 선택 H/S/L 축을 위로+ 아래로− 조절하며 이웃 색상에 가중 적용한다. 한 드래그는 Undo 한 단계다. 방향키/Shift 방향키도 지원한다. Escape는 도구 종료 후 패널 종료 순서이며 중간 종료도 현재 보정을 한 단계로 기록한다.
- Visualize Range와 선택 탭/색/도구는 UI 상태이며 레시피·내보내기에 포함하지 않는다. export는 colorMixer 데이터만 공통 렌더러에 전달한다. 스키마7에 Color Lab 값을 저장하며1~6의 누락값만 중립값으로 채우고 기존 믹서 설정은 보존한다. 샘플8개 상한·범위·유한수·고유 ID를 검사한다.
- 사진 제스처의 touch-action:none은 이미지/사진 배경/직접 조정 표면에만 둔다. 오버레이 패널 조상에는 두지 않아 모바일 세로 스크롤이 가능하도록 한다.
- 관련 검사: `npm test`, `npx playwright test tests/e2e/color-mixer.spec.ts`, 전체 E2E, beta/운영 base 빌드. CPU/GPU 색상 대응, 빨강 경계·중립값·범위 마스크, 확대 후 샘플링, 마스크 제외 PNG, JPEG/PNG·Original/Split·Context Loss, 레시피/Undo·반응형·성능을 확인한다. 기밀 평가·증거는 `.private/`에만 보관한다.

## Color Lab / RGB Base (beta)

- 화면 명칭은 Color Lab, 탭은 Spectrum / Color Focus / RGB Base다. 내부 colorMixer 키와 기존 ID는 유지한다.
- RGB Base는 colorMixer.rgbBase에 enabled, shadowsTint 및 RGB 각각 hue/saturation을 저장한다. 모든 조절값은 -100~100, 기본 0이다. Color Lab 전체 OFF는 세 기능을 모두 우회하며 RGB Base 전용 OFF/초기화는 Spectrum과 Color Focus를 유지한다. Reset entire Color Lab과 Reset All은 세 기능을 초기화한다.
- RGB Base는 노출·화이트밸런스 후, 기존 톤/LUT 처리 전에 선형 RGB 기본벡터 회전·채도 행렬을 적용한다. 중립 회색 응답과 휘도를 보존하며 음수 채널은 휘도를 중심으로 색역 압축한다. 암부 Tint는 선형 휘도 마스크로 초록↔마젠타를 조정하며 검정과 밝은 영역은 유지한다. 모든 값 0 또는 OFF면 shader 완전 우회다. 기존 LUT는 변경하지 않는다.
- RAW 카메라 프로필, Adobe 프로세스 버전 또는 Lightroom 수치 재현으로 표기하지 않는다. 프로세스 버전 선택기도 제공하지 않는다. 신규 레시피 스키마7은 RGB Base를 보존하며 구버전1~6의 누락값은 중립값으로 채운다.
- 공통 렌더러/내보내기, History, Reset, Color Focus의 reference sampling에 같은 RGB Base 설정을 사용한다. UI/샘플 마스크는 출력되지 않는다. 사진 크기·zoom/pan을 유지하는 기존 오버레이에 7개 슬라이더를 표시하고 숫자 클릭 단일값 초기화, 기본색별/전체 초기화를 제공한다.
- 검증: tests/rgbBase.test.ts와 tests/e2e/color-mixer.spec.ts에서 중립·비활성, RGB/암부/회색 극단값, CPU/GPU 대응, PNG/JPEG, Original/Split, Context Loss, 구레시피/저장/Undo·모바일 레이아웃을 확인한다. 실제 실행 결과·평가 이미지·성능 기록은 .private/에만 보관한다.

## PC Workspace와 상세 샤프니스 (beta)

- PC(1280px 이상) Open은 Photo / Workspace 모달을 연다. Photo는 한 장만 읽고 폴더 탐색을 연결하지 않는다. Workspace는 읽기 전용 showDirectoryPicker를 우선 사용하고 미지원 환경은 webkitdirectory 입력으로 대체한다. 현재 폴더 사진 형식은 JPEG/PNG/WebP이며 RAW 디코딩은 별도 미구현이다. 하위 폴더는 선택 옵션이며 기본 OFF다.
- 폴더는 이름순 메타데이터 목록으로 점진 탐색한다. 아래 Explorer는 가로 가상 스크롤로 화면 주변만 렌더링하고, 썸네일은 Worker 최대2개·192×128 이내·64개/8MiB LRU로 제한한다. 이전 폴더의 캐시/큐를 해제하고 선택 변경 시 기존 원본 디코딩을 취소한다. 파일/폴더는 업로드하거나 수정하지 않는다.
- 아래 Explorer는 헤더의 다른 버튼/정렬을 제외한 영역과 화살표로 접고 펼치며, 접으면 얇은 바만 남는다. 높이(120~300px)·스크롤·선택 상태를 보존하고 상단 편집 공간을 확장한다. 사진별 세션은 보정값·zoom/pan·Undo/Redo를 보존하되 최근50개 사진의 전체 이력만 유지하고 이전 사진은 최종 보정값을 유지한 단일 이력으로 압축한다. 이미지 버퍼를 세션에 보관하지 않는다.
- PC Film Profiles 위 Explorer는 현재 편집 결과를192×100 이내로 축소해 표시한다. 렌더 완료 이벤트로 최대 약3Hz 갱신하며 원본 해상도 readPixels를 추가하지 않는다. 제목/파일명/크기/폴더 순번을 표시한다.
- PC 톤 커브 WRGB/선택채널 초기화는 그래프 우상단으로 이동한다. 그래프는 투명하고 모든 설명/입출력/닫기/삭제/전체초기화 UI는 불투명한 배경을 사용한다. 태블릿·모바일 WRGB는 기존 필터 영역을 유지한다. Color Lab 팔레트는 모든 화면에서 패널 상단 탭 아래로 이동하고 제목·탭·팔레트는 스크롤 중 고정한다.
- 기존 Sharpness 자리는 접이식 Sharpening 그룹이다. Amount0~150(기본0), Radius0.5~3.0px(1.0), Detail0~100(25), Masking0~100(0). 숫자 클릭 해당값 초기화, 그룹/전체 Reset, 한 드래그 한 Undo를 지원한다. 원본 픽셀 기준 반경을 프리뷰/출력 크기에 환산한다.
- 새 선명도는 보정된 색의 휘도에서 두 크기의 주변 샘플로 계산하고 평탄 영역 마스크·halo 제한을 적용한다. 색/LUT/커브/Color Lab 후, 광학·그레인·날짜 전에 적용한다. 활성일 때만 중간 FBO 1개를 사용하며 float 렌더 지원 시 RGBA16F, 아니면 RGBA8이다. Amount0은 기존 단일 패스를 완전 우회한다. 드래그 중4방향·화면 크기 기준 긴 변384~768px 축소 프리뷰, 손을 떼면 기존 프리뷰 해상도·8방향으로 복원하며 export는 최종 품질이다.
- 마스크 보기와 100% 원본 픽셀 상세 창은 미리보기 전용이다. 모바일 조정 시트를 닫아도 마스크는 유지하며 사진 위 종료 버튼으로 끈다. 100% 창은 현재 화면 중심의 원본 영역을 최대384×260으로 잘라 표시하고, 닫으면 이전 zoom/pan을 복원한다. 상세 창에는 그레인·날짜를 넣지 않는다. 출력에는 마스크/상세 UI가 포함되지 않는다.
- 레시피 스키마7은 sharpening을 저장하고1~6을 읽는다. 이전 nonzero sharpness는 legacy 처리로 보존하며 새 조절값을 편집하면 advanced로 바꾼다. 기존 LUT를 변경하지 않는다. original 비교는 보정 baseline이 아닌 실제 입력 픽셀로 검증한다. RGBA16F 중간 버퍼 양자화로 활성 상태의 평탄 영역은 GPU별 최대1byte 차이를 허용하며 Amount0은 정확 일치해야 한다.
- 검증: tests/sharpening-workspace.test.ts, tests/workspaceSession.test.ts, tests/decoderAbort.test.ts, tests/e2e/workspace-detail.spec.ts 및 전체 회귀. 1만 항목 API 대체 테스트는 실제1만 원본 파일의 디코딩 성능 인증이 아니다. 실제 OS 폴더 권한창/실기기 모바일은 별도 수동 확인 범위다. Playwright trace/스크린샷 기본 출력은 .private/e2e-artifacts이며 기밀 평가 자료는 Git/빌드에 포함하지 않는다.

## 공용 Open / 사이드바 / 테마

- PC(1280px 이상)의 홈 Select Photo와 상단 Open은 uiStore의 동일한 Photo / Workspace 모달을 연다. 작은 화면은 기존 단일 사진 선택 동작을 유지한다. 사진/폴더 연결과 보정 상태는 editor/workspace store가 소유하며 uiStore는 화면 상태만 관리한다.
- PC 하단 Workspace Explorer에는 연결을 버리는 X를 두지 않는다. 접어도 폴더명·사진 수·복구 화살표가 남고 높이/스크롤/선택을 유지한다. Photo로 새 사진을 열거나 Workspace로 폴더를 교체하는 흐름은 유지한다.
- PC 좌우 사이드바는 독립적으로 접으며 얇은 복구 레일을 항상 남긴다. 패널 DOM을 유지해 스크롤·열린 그룹·선택·보정을 보존하고 홈 왕복에도 접힘 상태를 유지한다. 오른쪽 레일에서 Color Lab/Tone Curve/Camera Effects를 직접 열 수 있다. Open 모달의 backdrop은 사이드바 접기 버튼보다 위에 배치하여 배경 클릭을 차단한다. 작은 화면에서는 PC 접힘 상태와 무관하게 기존 태블릿/모바일 배치를 사용한다.
- Light/Dark 테마는 PC·태블릿 상단 Sun/Moon 버튼, 작은 화면 More 메뉴에서 전환한다. 기본은 Dark이며 hd2lab_film_studio_theme 키로 선택을 기억한다. 같은 origin의 운영/베타는 테마 선호를 공유하고 레시피 DB는 기존처럼 분리한다. 저장소 사용이 불가능하면 현재 세션에서 동작한다.
- UI 표면/글자/테두리는 CSS 변수로 테마를 바꾸며 사진·RGB 색상 칩·셰이더·LUT·출력에는 filter나 색상 변환을 적용하지 않는다. 히스토그램은 W/R/G/B 대비를 위해 중립 암부 배경을 유지한다. 초기 HTML과 앱 진입점에서 저장 테마를 적용해 재진입 시 깜박임을 줄인다. 테마는 레시피/Undo 이력에 포함하지 않는다.
- 관련 검사: tests/uiStore.test.ts, tests/e2e/theme-sidebars.spec.ts와 전체 회귀. PC 홈/편집 Open 일치, 레일 복구·스크롤 보존, 하단 X 부재·복구, 라이트 홈/조정/Color Lab/커브, 사진 픽셀 불변·재로드 테마 보존, 모바일 넘침을 확인한다. 베타·main 배포와 각 공개 URL 및 이전 캐시 업데이트를 별개로 확인한다. 이번 사용자 지시는 beta 검증 후 main 병합·운영 배포까지 승인한 범위다.

## Phase 1 공통 파이프라인 기반 (feature/phase1-pro-engine)

- Preview와 Export는 `src/engine/pipeline/renderSettings.ts`의 `RenderSettings`(필름·조정·커브·Color Lab·샤프닝·카메라)를 공통 입력으로 사용한다. 새 보정 그룹은 반드시 `RenderSettings`에 추가하고 Viewport와 `prepareExportImage(image, lut, settings, options, onProgress?)` 양쪽에 같은 객체를 전달한다. Preview 전용 플래그(마스크·드래프트·reference·visualize·비교 모드)는 `RenderRequest`에만 둔다.
- 레시피 기능 그룹은 `src/engine/pipeline/recipeFeatures.ts`의 `RECIPE_FEATURES`에 정규화·검증 함수를 등록한다. `recipeStore`는 레지스트리만 순회하며 기능별 하드코딩을 추가하지 않는다. 현재 스키마는 7이며 새 필드를 도입하는 체크포인트에서 8로 올리고 1~7 마이그레이션을 유지한다.
- 셰이더 기능 청크는 `src/engine/pipeline/shaderChunks.ts`의 `FRAGMENT_FEATURE_CHUNKS` 순서로 단일 프래그먼트 프로그램에 합성한다. 새 GLSL 헬퍼는 이 배열에 등록하고 기존 LUT·색 수학은 변경하지 않는다.
- FBO/텍스처는 `src/engine/renderer/renderTarget.ts`의 `RenderTarget`으로 할당·크기 재사용·명시적 `dispose`를 관리한다. 컨텍스트 복구·비활성화·destroy 시 즉시 해제한다.
- Preview/Export 정합성 게이트: `npx playwright test tests/e2e/render-parity.spec.ts`. 중립 파이프라인은 PNG 픽셀 차이 0~1, JPEG는 8 이하를 허용한다. 색·커브·Color Lab·고급 샤프닝·날짜/광학을 모두 포함한 설정으로 확인한다.
- 레시피 호환 게이트: `tests/recipeCompat.test.ts`가 스키마 1~7 정규화, 레거시 sharpness 매핑, 미래 버전 거부, 기능별 오류 메시지를 확인한다.

## Phase 1 CP1 계약 (feature/phase1-pro-engine)

- 공통 계약은 `src/engine/contracts/`에 있다. 단계 순서 `PIPELINE_STAGES`는 source → optical → geometry → tone → look → colorLab → local → detail → composite → output이며, 모듈은 `EditModuleRegistry`에 `{id, stage, requires, contractVersion:1, role?, isActive?, resourceUsage?, execute?}`으로 등록한다.
- `ImageBuffer`/`DecodedSource` 작업 버퍼는 `linear-srgb` float(16/32-bit)만 허용한다. Q03이 디코딩을 소유하고 `assertDecodedSource` 계약을 만족해야 한다.
- `RenderSettings.geometry`는 계약에만 추가되었고 아직 렌더러가 적용하지 않는다. 기하 구현 전 비항등 값을 호출부에서 전달하지 않는다. Preview/Export는 `resolveRenderPlan`의 지문이 같아야 하며 비교/분할/마스크 보기 플래그는 Export에 전달하지 않는다.
- Recipe v8은 `geometry`만 추가한 계약이며 `CURRENT_SCHEMA_VERSION`은 기하 구현 체크포인트까지 7이다. `toRecipeV8`은 순수 변환이고 `validateRecipeV8Geometry`가 가져오기 geometry를 검증한다. v8 가져오기는 `geometry` 래퍼를 요구하며 flat `{rotation,...}`·`geometry: null/undefined`·배열은 거부한다. 마스크는 계약 타입만 있고 저장·렌더하지 않는다. 마스크 한도는 `validateMasks`가 17번째 마스크·65번째 스트로크·1025번째 포인트를 실제로 거부하는 테스트로 고정한다.
- `ResourceScope`는 리소스를 역순으로 해제하고 해제 후 사용을 거부한다. AI는 `src/engine/contracts/ai.ts`의 Phase 2 설명자만 있으며 `CORE_AI_MODULES`는 비어 있어야 한다.
- 설계 문서: `docs/phase1/ARCHITECTURE.md`, `ENGINE_CONTRACT.md`, `MODULE_OWNERSHIP.md`, `RECIPE_SCHEMA.md`. Q02~Q04 연동은 `docs/phase1/INTEGRATION_GUIDE.md`를 따른다.
- 계약 검증: `npx vitest run tests/engineContracts.test.ts tests/engineContractCorrective.test.ts`, 전체 `npm test`, `npm run build`, `npm run build:beta`, `npx playwright test tests/e2e/render-parity.spec.ts`, `npx playwright test tests/e2e/geometry-contract.spec.ts --project=chromium`. 왜곡 계수는 범위 검사 후 Q02와 같은 가역성 게이트(방사 257샘플 r≤1.5 단조성, 접선 `[-1.2,1.2]²` 17×17 Jacobian 행렬식 > 1e-6)를 통과해야 하며 CORE-05 테스트가 이를 고정한다. 공통 파일 변경은 Q01 리뷰와 계약 테스트 갱신이 필요하다.

## Phase 1 CP1.1 보완 (feature/phase1-pro-engine)

- 모듈 등록 순서는 stage 우선순위 + 의존성 위상 정렬이며 역순 등록도 같은 순서다. 활성 모듈이 비활성 기능을 요구하면 계획 해석이 실패한다. 새 기능은 `renderPlan.ts`가 아니라 registry 등록으로만 활성화한다.
- `src/engine/contracts/geometryMappings.ts`가 기하 순/역매핑의 CPU 기준이다. 적용 순서는 `GEOMETRY_TRANSFORM_ORDER`(flip → rotate → straighten → crop) 하나뿐이며, GLSL 일치는 `tests/e2e/geometry-contract.spec.ts`가 검증한다. 비항등 기하는 기하 렌더 체크포인트 전까지 호출부에서 전달하지 않는다.
- `src/engine/contracts/optical.ts`는 Q02와 같은 NIS 호모그래피·Brown-Conrady 왜곡·원근 quad 계약이며, `validateOpticalTransform`이 Q02 §12.1.1 가역성 게이트(방사 단조성·접선 Jacobian)를 동일 임계값으로 적용한다. `src/engine/contracts/localAdjustments.ts`는 마스크 그룹 계약 전용이며 UI·저장·렌더에 연결하지 않는다.
- `src/engine/contracts/resourceBudget.ts`의 `decideResourceAllocation`/`ResourceBroker`를 Batch Queue와 렌더러가 공유한다. `createRenderSession`의 `finish()`/`cancel()`은 멱등이며 grant를 한 번만 반환한다.
- `src/engine/contracts/recipeValidation.ts`가 버전 판별·저장 키·저장 가드를 소유한다. 현재 상한은 7이며 Stable/Beta 키는 `RECIPE_STORAGE_KEYS`로 분리된다.
- 회귀 게이트: `tests/engineContractCorrective.test.ts`(CORE-01~10), `tests/recipeCompat.test.ts`(v1~v7), `tests/e2e/render-parity.spec.ts`(실제 픽셀), `tests/e2e/geometry-contract.spec.ts`(CPU/GPU 매핑).
- CP2-02 실행기: `src/engine/pipeline/renderPipeline.ts`가 `resolveRenderPlan` 순서대로 `EditModuleRegistry.execute`를 호출하고 RenderSession으로 리소스 수명을 소유한다. Preview는 동기(`runRenderPipelineSync`), Export는 비동기(`runRenderPipeline`) 경로이며 AbortSignal은 단계 경계마다 검사한다. `assertRenderPlanParity`가 Preview/Export 지문 불일치를 차단한다. 기존 WebGL 렌더러는 `src/engine/renderer/webglPipelineBackend.ts` 어댑터로 연결하며, geometry/optical 모듈이 없는 현재는 픽셀 경로가 이전과 같다. Recipe v8 상한은 7로 유지한다(ENGINE_CONTRACT §8.1).

## E2E 실행 격리 (WO-CP2-00)

- 에이전트별로 dev 서버 포트와 Playwright 출력 폴더를 분리한다. 다른 워크트리의 서버를 재사용하거나 전체 E2E를 동시에 실행하지 않는다.
- `playwright.config.ts` 환경 변수:

| 변수 | 기본값 | 역할 |
| --- | --- | --- |
| `E2E_PORT` | `5173` | `baseURL`과 `npm run dev -- --port <port> --strictPort`를 함께 결정 |
| `PW_REUSE_SERVER` | 미설정(false) | `1`일 때만 기존 서버 재사용. 미설정 시 점유 포트면 즉시 실패 |
| `PW_OUTPUT_DIR` | `.private/e2e-artifacts` | trace·스크린샷 출력 폴더 |
| `PW_PROJECT` | 전체 | 쉼표 구분 프로젝트 선택(예: `chromium`) |

| 에이전트 | 포트 | 권장 출력 폴더 |
| --- | --- | --- |
| Q01 | 5173 | `.private/e2e-artifacts/q01` |
| Q02 | 5273 | `.private/e2e-artifacts/q02` |
| Q03 | 5373 | `.private/e2e-artifacts/q03` |
| Q04 | 5473 | `.private/e2e-artifacts/q04` |
| Q05 | 5573 | `.private/e2e-artifacts/q05` |

- 실행 예: `E2E_PORT=5173 PW_OUTPUT_DIR=.private/e2e-artifacts/q01 npx playwright test --project=chromium`.
- 시작 전 `lsof -nP -iTCP:$E2E_PORT -sTCP:LISTEN`이 비어 있어야 한다. E2E가 만든 `docs/screenshots/*.png` 변경은 커밋하지 않고 원복한다.

## SC-01 계약 중재와 문서 소유권

- `docs/HARNESS_GUIDE.md`는 **Q01 단독 소유**다. Q02/Q03/Q04는 직접 추가·수정하지 않고 목적, 최소 diff, 계약 영향, 실행 검사, 되돌릴 방법을 Q01에 요청한다. 이 절은 Q03/Q04 브랜치의 PoC 안내를 Q01이 흡수한 것이다.
- 버퍼 경계: 제품 경계는 Q01 `ImageBuffer`(linear-srgb, RGBA float)다. Q03 RGB 3ch `SceneLinearFrame`은 내부 전용이며 RGBA16F/32F 어댑터를 거쳐 `assertDecodedSource`를 통과해야 한다. SDR도 float 작업 버퍼를 쓰고 `rgba8` 작업 버퍼는 금지한다.
- 광학 경계: Q02 통합 시 Q01 `OpticalTransform`만 사용한다. Q02 `OpticalGeometry`는 내부 타입이며 경계를 넘기지 않는다.
- 마스크 한도: `MAX_MASKS=16`, `MAX_STROKES=64`, `MAX_STROKE_POINTS=1024`가 잠정 정본이다. Q02가 GLSL uniform 예산을 제출하면 Q01이 확정한다.
- Export 취소: `prepareExportImage`의 선택적 6번째 인자 `ExportControl { signal?, onStage? }`를 사용한다. `AbortError`로 거부하고 renderer/canvas를 즉시 해제한다. IF-03 선택 상태와 IF-05 추천 레지스트리는 CP1.1 범위 밖으로 연기한다.
- 계약 검증에 `tests/engineContractCorrective.test.ts`의 SC-01 arbitration 테스트를 포함한다.

## Q03 Imaging PoC 안내 (Q03 브랜치 전용, 배포 제외)

- `poc/q03-imaging/`는 Phase 1 Q03(RAW/Video) 기술 검증용 독립 정적 PoC다. 제품 `src/`·`public/`·`dist/`·GitHub Pages 배포 경로에 포함하지 않는다. 통합 전에는 Q03 브랜치에만 존재한다.
- 실행: `cd poc/q03-imaging && npm ci`, 입력 fixture는 `bash scripts/fetch-raw-samples.sh`(RAW, canonical URL + `scripts/raw-samples.sha256` 검증, `Q03_TESTDATA`로 대상 경로 변경)와 `bash scripts/make-fixtures.sh`(ffmpeg 합성 비디오 5종 기본 + silent/portrait/rot90/VFR/45s). `testdata/`, `node_modules/`, `dist/`, 트랜스코드 출력 `results/video/out_*`는 Git 제외다.
- 측정: `node scripts/run-raw.mjs`, `node scripts/run-video.mjs` 뒤 `build-summary.mjs`/`summarize-raw.mjs`/`summarize-video.mjs`로 표를 만든다. 드라이버 실행 중에는 파일을 수정하지 않는다(Vite 재시작으로 측정이 중단된다).
- RAW 단계 스위치: `RAW_SKIP_MAIN`, `RAW_SKIP_CONTRACT`, `RAW_SKIP_ROBUSTNESS`, `RAW_SKIP_RELEASE`, `RAW_FILES=cr3_canon_r6m3`, `RAW_LIBRAW=0`. 단계별 실행은 기존 결과 JSON을 덮어쓰지 않는다.
- Video 스위치: `VIDEO_FILES`, `VIDEO_SKIP_BENCH`, `VIDEO_SKIP_BUDGET`, `VIDEO_SKIP_CANCEL`, `VIDEO_SKIP_LONG`. 자동화에서는 `page.exposeFunction('__q03Sink')`로 Node fs 스트림을 제공해 Base64 메모리 버퍼 없이 출력 파일을 만든다. 취소 검증은 앱 내부 abort(`abortAfterMs`)와 외부 `cancelRun()` 두 경로를 모두 실행한다.
- Assertion: `node scripts/check-raw.mjs`(RAW 114개), `node scripts/run-video.mjs` 자체 assertion. 실패 시 exit 1, 결과는 `results/raw/assertions.json`, `results/video/assertions.json`.
- 회귀 게이트(측정 없이 실행 가능): `npm run verify` = `tsc --noEmit`(src/shared·tests) + `node --js-float16array --test tests/*.test.ts`(Q01 계약/어댑터 단위 테스트 12개) + `node scripts/check-q01-sync.mjs`(vendored Q01 계약 SHA 일치). 테스트는 Q01 `assertDecodedSource`를 그대로 import하므로 계약 위반 시 실패한다.
- Q01 경계: PoC 내부 표현은 3채널 `SceneLinearFrame`이고, 제품 경계로 넘길 때만 `sceneLinearToQ01DecodedSource`가 RGBA float(rgba16f/rgba32f, alpha=1)로 확장한다. `DisplaySrgb8Frame`은 출력 전용이며 파이프라인 입력으로 쓰지 않는다. 계약 원본은 `src/shared/q01/imageBuffer.ts`에 바이트 동일 복사본으로 두고 `SOURCE.md`에 출처 SHA를 기록한다. (Q01 소유 절과 중복될 경우 위 계약 절이 우선하며, 이 두 줄은 PoC 실행 안내다.)
- 원칙: 확인하지 않은 포맷·코덱·기기(iOS Safari 포함)를 지원으로 표시하지 않는다. 내장 JPEG 프리뷰를 RAW 현상 결과로 쓰지 않는다. 수치는 headless 소프트웨어 GL·WASM 1스레드 기준이다.
- 문서: `docs/phase1/RAW_POC.md`, `VIDEO_POC.md`, `Q03_SUPPORT_MATRIX.md`, `Q03_LICENSE_REVIEW.md`. 측정 원시값은 `poc/q03-imaging/results/`에 JSON/표로 보존한다.

## Q04 Application PoC 안내 (Q04 브랜치 전용)

- `src/poc/q04/`는 Q01 공통 상태/Recipe 인터페이스 확정 전까지 기존 store·컴포넌트를 수정하지 않는 독립 PoC다. 통합 시점에만 기존 코드를 변경한다. 통합 전에는 Q04 브랜치에만 존재한다.
- 신규 검사: `npx vitest run tests/q04Workspace.test.ts tests/q04Batch.test.ts tests/q04Metadata.test.ts tests/q04Analysis.test.ts` (성능 검사는 별도). `tests/q04Perf.test.ts`는 벽시계 측정이므로 기본 병렬 `npm test`에서 제외되고 `npm run test:perf`(vitest.perf.config.ts, 단일 워커)로 **직렬 실행**한다. 기본 config에서 perf 파일을 직접 지정하면 exclude되어 "No test files found"(exit 1)이므로 perf config를 명시해야 한다. 6라운드의 min/median/p95/max를 출력하고 median으로 판정하되 임계값은 완화하지 않는다(최소값 단독 판정 금지). 임계값 초과는 회귀 증거로 취급한다.
- 측정 도구: `node tools/q04-bench/bench.mjs`(로컬 Vite dev 서버 + Playwright Chromium, `public/samples`로 실제 decode→WebGL export→encode 실행, 업로드 없음). `Q04_BENCH_GPU=1`은 headless ANGLE Metal 실GPU를 요청하며 미지정 시 SwiftShader 수치(느린 하한)다. `Q04_BENCH_PORT`, `Q04_BENCH_JSON=0` 지원. CI 대상이 아니며 로컬 참고 수치로만 보고한다.
- 결과 문서: `docs/phase1/WORKSPACE_POC.md`, `BATCH_POC.md`, `RECOMMENDATION_POC.md`, `CP1_1_INTERFACE_REQUIREMENTS.md`. 추천 타깃 상수는 학습 데이터가 아닌 레지스트리 설명 기반 휴리스틱이므로 UI에 점수 근거를 항상 노출한다.
- 배치 동시성은 기기 권장값(`resources.ts`, 최대 4·모바일 2)을 쓰고 Queue의 전역 안전 상한은 8(재시도 상한 10)이다. NaN/Infinity·소수 입력은 클램프되며, 풀해상도 이미지를 여러 장 동시에 메모리에 보관하지 않는다는 제품 원칙을 유지한다. 기밀 평가·원본 대응 자료는 기존대로 `.private/`에만 둔다.
- CP1.1 계약 반영: Export 취소는 `ExportControl`(Q01 SC-01)을 `batchExport` 어댑터에서 전달하고, 편집 상태는 `EditState.geometry`를 어댑터로 분리 보존(v7 레시피 미저장), 배치 예산은 `ResourceBroker`를 사용한다. IF-01은 SC-01로 해소, IF-03/IF-05 통합은 PO 승인 전까지 연기한다.



## WO-HF-01.1 Subject matte 클린업과 크롭 재추론 (2026-11-29)

- 자동 매트 알파는 모델 512 그리드에서 **억제 전용** 클린업(`src/engine/optical/matteCleanup.ts`)을 거친 뒤 작업 해상도로 업샘플된다. 백드롭 정규화 컨볼루션(반경 24)·색 거리·구조 그라디언트·모델 불확실성 게이트를 모두 만족하는 픽셀만 낮추고, 0.04 이하는 소프트 플로어로 0에 붙인다. 알파를 올리는 경로는 없으므로 수동 스트로크를 깎지 않는다.
- 자동 결과 피복이 0.4% 미만이면 워커가 **피사체 크롭으로 재추론**한다(`MATTE_RETRY_CROPS`: 중앙 0.60 → 모서리 4장, 최대 5회, 프레임 그리드 max 병합). 정상 경로의 추론 횟수는 1회 그대로이고, 실패 경로에서만 추가 추론이 발생한다. 결과 메시지의 `retryCrops`가 패널에 `crop retry ×N`으로 표시된다.
- 수동 교정 재보정(`refine` 메시지)은 클린업을 다시 적용하지 않는다. 합성 알파에는 이미 클린업된 베이스와 사용자 스트로크가 들어 있어, 재적용하면 브러시 결과가 깎이기 때문이다.
- 업샘플 구현(`matteRefine.ts`)은 9151d7e와 같다. 대체 업샘플(Guided filter)·색선 기반 알파·전역 바이리랄 샤프닝은 `docs/qa/hf01_1/README.md` §9에서 실측 비교 후 기각했다. 다시 시도하려면 같은 지표(soft edge·경계 전이·피복)를 전 케이스에서 비교해야 한다.
- 검사: `npx vitest run tests/matte-cleanup.test.ts tests/matte-refine.test.ts tests/subject-matte.test.ts tests/matte-client.test.ts`.

## WO-HF-01.3 Alpha × PSF 통합과 UAT 하네스 (2026-11-30)

- 레거시 Geometry·Local Masks UI는 `PhaseTools`에서, 캔버스 오버레이는 `Viewport`의 `LEGACY_*_UI` 상수에서 숨긴다. 엔진·계약·레시피 필드는 그대로이므로 되살릴 때는 상수와 섹션만 복원한다.
- Lens Blur는 **서브젝트 매트가 있을 때만** 동작한다(`planLensBlur(state, size, capability, alpha)`). 매트도 레거시 depth 가이드도 없으면 `null`이므로 radial 자동 폴백을 다시 넣지 않는다.
- 합성은 `배경판(정규화 컨볼루션) → PSF 게더 → 알파 합성` 순서다. `LENS_PLATE_FRAGMENT`(시드 1회 + 정제 3회, 하프 해상도)와 `LENS_BLUR_FRAGMENT`의 `u_q02_lens_alpha_mode` 경로를 함께 고쳐야 한다. 타일 내보내기는 `LensBlurPlan.alphaRect`(프레임 UV)로 크롭과 매트를 맞춘다.
- P0.1 이후 모바일 반복 추론은 세션 재사용과 `u2netp-320` 경량 경로로 보호한다.

## 누끼 모델 드롭다운 · 최적화 · PWA 리로드 보류 (2026-12-01)

- **편집 중 PWA 자동 리로드 보류**: `src/pwa.ts`는 `shouldDeferReload`를 지원하며 `src/main.tsx`가 `currentView === 'editor' || image !== null`일 때 자동 `location.reload()`를 보류한다. 보류된 업데이트는 `App.tsx`의 비침습 배너(`sw-update-banner`)에서 수동 적용하거나 홈 화면 복귀 시 자동 반영한다.
- **환경 기반 모델 게이팅 & 명시적 로드**: `LensBlurPanel`의 자동 Prewarm을 PC/모바일 모두에서 제거했다. `evaluateMatteModels()`(`src/engine/optical/matteRuntimePolicy.ts`)는 번들된 3종(`u2netp-320-fp32-compat` 4 MB, `modnet-512-fp16` 12.4 MB Apache-2.0, `birefnet-lite-512-fp16` 94 MB WebGPU)만 드롭다운(`matte-model-select`)에 노출하며, 모바일 및 WebGPU `shader-f16` 미지원 PC에서는 `birefnet-lite-512-fp16`을 `disabled`로 차단한다. 사용자는 드롭다운 선택 후 `Load` / `Unload` 또는 `Auto subject`로 명시적 로드·해제한다.
- **추론·후처리 최적화**: `matte.worker.ts`의 강제 검은 이미지 warm-up 추론을 제거하고 `squareRgba(guide, size)` 중복 호출을 1회 재사용으로 통합했다. `matteRefine.ts`는 `colorLut`/`spatial` 커널을 모듈 레벨 캐싱하며, `matteModel.ts`는 검증 헤더가 있는 Cache Storage 히트에서 중복 SHA-256 해싱을 생략한다.
- **PC/모바일 누끼 UI**: `LensBlurPanel`을 2열 버튼 그리드와 2단 슬라이더로 정비하고 개발자 진단 테이블은 `?debug=1` 전용으로 숨겼다. 모바일에서 브러시(`Add`/`Remove`)를 켜면 하단 시트가 자동 닫히고 `Viewport` 상단에 플로팅 브러시 바(`floating-matte-brush-bar`)가 표시된다. `MatteInspector`는 접이식(`<details>`)로 배치해 이중 스크롤을 방지한다.

- 검사: `npx vitest run tests/alpha-psf.test.ts tests/lens-photo-state.test.ts tests/lens-blur.test.ts tests/lens-tiled.test.ts`.
- UAT 하네스: `npx vite build` → `node tools/qa/hf013-serve.mjs --root dist --port 4173` → `node tools/qa/hf013-uat.mjs --phase blur|inspect|mobile|ui ...`. 가중치는 `public/models/`(로컬 제외)에 둔다. 게이트웨이 호스트에서 BiRefNet WebGPU는 GPU 프로세스를 죽여 WebGL 프리뷰까지 잃으므로 하네스가 기본으로 그 가중치만 차단하고(`HF013_ALLOW_WEBGPU_MODEL=1`로 해제) 앱의 WASM 폴백으로 검증한다. 근거와 수치는 `docs/qa/hf01_3/README.md`.
- 갤러리·지표: `python3 tools/qa/hf013-gallery.py --raw <raw> --out docs/qa/hf01_3`.
