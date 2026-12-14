# 구조와 배포

## 실행 환경

| | 버전 | 실행 |
|---|---|---|
| Java | OpenJDK 21.0.2 (Temurin) | `javac -encoding UTF-8 -g:none -Xlint:deprecation` → `java -Xmx512m -XX:+UseSerialGC` |
| Python3 | Python 3.13.13 | `python3` (재귀 제한 등 기본값 그대로) |

버전은 [`docker/runner.Dockerfile`](../docker/runner.Dockerfile)의 `JAVA_VERSION`, `PYTHON_VERSION` 빌드 인자로 바꿀 수 있습니다.
버전을 바꿀 때는 맞추려는 채점 환경에서 `System.getProperty("java.version")` / `sys.version`을 출력해 확인한 뒤 맞추세요.

## 배포 구조

2026-10-28부터 운영 API는 Pages Worker 안에서 돕니다(`API_MODE = "worker"`). pahidc에는 채점(judge·runner)과 게이트웨이만 있습니다.

```
solveline.simplyimg.com ─ Cloudflare Pages
  ├─ web 정적 파일 (React 웹 IDE)
  └─ _worker.js (Pages Worker)
       ├─ /api/catalog/*   → R2 solveline-catalog (공용 문제 게시 사본, 캐시)
       ├─ /api/internal/r2 → R2 catalog/·testsets/ (pahidc가 쓰는 프록시, R2_PROXY_SECRET)
       ├─ /api/*           → Hono API (D1 solveline: 사용자·제출 기록의 원본)
       └─ 채점 요청 → JUDGE_URL = solveline-api.simplyimg.com/judge
                         └─ Cloudflare Tunnel → pahidc 127.0.0.1:8083
                             └─ nginx 게이트웨이 /judge/ → judge:8790 (대기열·디스패처·테스트셋 캐시, HMAC 서명)
                                                            └─ runner (네트워크 없음, unix 소켓)

Cloudflare Workers apps/mailer (cron) ─ 일일 메일, 같은 D1을 쓴다
```

Worker API는 runner에 직접 닿지 않습니다. runner 컨테이너는 네트워크가 없고 judge와 공유 볼륨의 unix 소켓으로만 통신합니다. 실행은 judge에 맡기고, judge가 끝난 결과를 `RESULTS_URL`(공개 주소)의 `/api/internal/judge/results`로 Worker에 보냅니다([`decisions/0007-serverless-worker-and-judge.md`](decisions/0007-serverless-worker-and-judge.md)). judge는 테스트셋도 Worker의 `/api/internal/r2`를 거쳐 R2 `testsets/`에 올립니다. pahidc에는 사용자 데이터와 로그인 비밀을 두지 않습니다. 게이트웨이의 `/api/`(예전 pahidc api)는 롤백용이며 평소에는 꺼져 있습니다.

채점 흐름(자세히는 [`decisions/0003-judge-pipeline.md`](decisions/0003-judge-pipeline.md)):

```
브라우저 ─POST /api/submissions─▶ Worker: D1 submissions 표(queued) ─서명 POST /judge/jobs─▶ judge: 대기열 ─디스패처(코드 실행 > 제출)─▶ 빈 runner 슬롯
   └─ GET /api/submissions/:id?wait= 로 결과 조회(judge에 긴 조회 위임)   runner: 테스트셋을 해시로 캐시, 없을 때만 받음 (409 → 업로드)
judge ─서명 POST /api/internal/judge/results─▶ Worker: D1에 결과·점수·마지막 제출 기록(같은 결과는 한 번만 반영)
```

`main` 푸시 → `Production deployment` 워크플로(self-hosted runner `solveline-production`) → `/etc/solveline/judge.env` 기록 → web·Worker 빌드 → judge·runner·게이트웨이 `docker compose up --build` → Pages 비밀·D1 마이그레이션 → (롤백 기간 뒤 한 번) 예전 사용자 데이터 정리 → Pages 업로드 → 공개 주소 헬스 체크. PR의 `check`, `docker`, `secret-scan`은 기존처럼 GitHub-hosted에서 실행합니다.

배포 준비·전환·롤백은 [Pages 배포](pages-deployment.md)를 참고하세요.

## 이름

서비스 이름은 **Solveline**입니다(예전 이름 codetest). 패키지 `@solveline/*`, compose 프로젝트 `solveline-production`, 서버 경로 `/var/lib/solveline`·`/etc/solveline`, 세션 쿠키 `solveline_session`, DB 파일 `solveline.db`를 씁니다.
예전 이름에서의 이전은 배포 스크립트([`scripts/deploy-production.sh`](../scripts/deploy-production.sh))와 api가 한 번 처리합니다: 예전 compose 프로젝트를 내리고 데이터 폴더를 옮기며, `codetest.db`는 `solveline.db`로 바꾸고, 예전 세션 쿠키와 창 크기 설정은 계속 읽습니다.
예전 주소 codetest.simplyimg.com은 solveline.simplyimg.com으로 이동합니다.

## 자동 저장

작성 변경은 계정 이메일·문제 ID로 분리한 브라우저 localStorage에 보관합니다. 서버 동기화가 끝난 필드만 지우고, 전송 중 추가된 편집은 다음 요청에 남깁니다. 5초 유휴·최대 30초 간격으로 변경분을 전송하며 풀이 시간만 바뀌면 60초마다 보냅니다. 실행·제출 전에는 내용 변경부터 동기화합니다. 페이지 이탈 시 작은 변경은 keepalive로 전송을 시도하고 큰 변경은 로컬에서 보존합니다.

문제 이동 후에도 Shell의 큐가 미전송 문제를 처리하며, 연결 복구 시 재시도합니다. 로그아웃하면 전송을 중지하고 다른 계정의 임시 저장은 읽지 않습니다. 서버도 `X-Draft-Owner`와 로그인 세션을 비교합니다. 여러 탭의 전송은 Web Locks가 제공되는 브라우저에서 문제별로 직렬화합니다. 같은 필드를 여러 기기에서 동시에 고치면 마지막 서버 저장이 반영됩니다.

브라우저 저장 공간이 부족하거나 차단되면 화면에 로컬 저장 실패를 표시하고 메모리 변경을 서버로 보냅니다. 서버 동기화 전 브라우저 데이터를 삭제하면 해당 기기의 미전송 변경은 복구할 수 없습니다. 로컬 캐시는 서비스 워커가 아니므로 네트워크 없이 사이트 전체를 처음 여는 기능은 제공하지 않습니다.

## 반응형 화면

| 폭 | 대상 | 문제 화면 |
|---|---|---|
| 768px 미만, 또는 가로 휴대폰 | 휴대폰(아이폰·갤럭시·폴드) | 문제·코드·결과 탭 + 하단 실행 바, 코드·결과 탭은 상단바·제목 숨김, 코드를 쓰는 동안은 탭·실행 바까지 숨김, 테스트 케이스는 카드 |
| 768px 이상 | 태블릿 세로·가로, 데스크톱 | 문제 / 에디터·결과 좌우 분할(크기 조절). "에디터 넓게 보기"로 문제 설명·상단바를 접고 에디터·결과만 볼 수 있다 |

- 앱은 화면에 고정한다(`#root` position fixed). 평소에는 브라우저 영역 전체(`inset: 0`)를 채우고, 화상 키보드가 열려 있을 때만 `visualViewport`의 높이·위치(`--app-h`·`--app-top`, `apps/web/src/main.tsx`)로 키보드 위 영역에 맞춘다(iOS Chrome은 도구 막대가 접히고 펴질 때 visualViewport 높이가 실제보다 짧게 잡혀 평소에는 쓰지 않는다). 문서는 스크롤하지 않고 긴 화면은 `#root` 안에서 스크롤한다. 안드로이드는 `interactive-widget=resizes-content`.
- 호환: dvh를 모르면 100vh, `overflow-x: clip`을 모르면 hidden으로 대체. 안전 영역은 위·좌·우를 `#root`에서, 아래는 홈 화면 앱(standalone)일 때만 하단 바에서 비켜 간다.
- 휴대폰 배치 판단(`apps/web/src/lib/narrow.ts`): 폭 768px 미만, 또는 화면 짧은 변이 500px 이하인 터치 기기(가로로 눕힌 휴대폰). 높이는 지금 보이는 높이가 아니라 기기 화면(`screen`) 크기로 본다. 보이는 높이는 화상 키보드가 올라오면 줄어, iPad 가로(특히 iOS Chrome)에서 에디터를 누르면 휴대폰 배치로 바뀌어 에디터가 사라졌다(#243). 360px 미만(갤럭시 폴드 덮개 화면, 아이폰 SE)은 상단바 로고 글자를 숨긴다.
- iOS는 입력칸 초점 때 자동 확대되지 않도록 `maximum-scale=1`을 iOS에서만 붙인다(손가락 확대는 그대로).
- 휴대폰 에디터: 자동 대문자·자동 수정·맞춤법 검사를 끄고, 긴 줄은 그 줄 들여쓰기 + 2칸으로 줄바꿈, 접기 여백 없음, 끝에 40vh 여백(마지막 줄도 키보드 위로 올릴 수 있게). 오른쪽 빠른 스크롤 손잡이, 두 손가락으로 글자 크기 9~22px(기기에 저장, 기본 13px, iOS는 제스처 이벤트로 받아 키보드 여닫기와 상관없이 같게). 화면 크기가 바뀔 때 iOS 글자 자동 확대는 끈다(`text-size-adjust: 100%`).
- 코드·결과 탭(`html[data-code-focus]`)은 상단바·제목 줄을, 에디터 초점(`html[data-typing]`)·키보드 열림(`html[data-keyboard]`)은 탭·실행 바를 숨긴다.
- 노치·홈 막대는 `env(safe-area-inset-*)`로 비켜 간다. 폭 판단은 `apps/web/src/lib/media.ts`.

