# API

전체 스키마는 [`packages/shared/src/index.ts`](../packages/shared/src/index.ts)에 있습니다. 문제·폴더 조회(GET)는 비회원도 되고, 나머지는 로그인 세션이 필요합니다. 문제·폴더·히든 케이스를 바꾸는 요청은 편집 권한이 있어야 합니다.

| Method | Path | 설명 |
|---|---|---|
| `GET` | `/api/auth/google/start` | Google 로그인 시작(로그인·회원가입 공통) |
| `GET` | `/api/auth/google/callback` | Google 인증 결과. 기존 회원은 로그인, 새 계정은 `/signup`으로 |
| `GET` `POST` | `/api/auth/signup` | 가입 대기 중인 Google 계정 / 약관 동의 후 가입 |
| `GET` | `/api/auth/session` | 세션 상태와 로그인한 계정(편집 권한 포함) |
| `POST` | `/api/auth/logout` | 로그아웃 |
| `GET` | `/api/public/config` | 공개 설정(문의 이메일, 약관 버전, 문제 가져오기 사용 여부 `importEnabled`) |
| `POST` | `/api/admin/login` | 관리자 모드(마스터 비밀번호) |
| `GET` | `/api/admin/users`, `/api/admin/users/{id}` | 사용자 목록 / 상세 현황 |
| `PUT` | `/api/admin/users/{id}/role` | 편집 권한 주기·회수 |
| `DELETE` | `/api/admin/users/{id}` | 사용자 삭제(풀이 기록 모두 삭제) |
| `PUT` | `/api/admin/collections/{id}` | 컬렉션 이름·설명 바꾸기(이름의 `/`는 계층) |
| `GET` `PUT` | `/api/admin/signup-settings` | 신규 가입 허용 여부 조회·변경 (`{ signupEnabled: boolean }`, 마스터 전용) |
| `GET` | `/api/runtime` | runner 상태와 Java·Python 버전 |
| `GET` | `/api/catalog/index` | 카탈로그 목록: 문제 요약(내용 해시 `version` 포함)·기본 폴더·컬렉션. 로그인과 무관, Worker가 엣지에 캐시([0006](decisions/0006-catalog-r2-worker.md)) |
| `GET` | `/api/catalog/problems/{id}?v={version}` | 카탈로그 상세(공용 문제 내용). `v`가 맞으면 1년 캐시 |
| `GET` | `/api/me/problems` | 내 풀이 상태가 있는 문제만(북마크·개인 폴더·언어·풀이 시간·마지막 제출) |
| `GET` | `/api/me/problems/{id}` | 문제 하나의 내 상태(작성 코드·내 케이스·메모 등). 웹이 카탈로그 상세와 합친다 |
| `POST` | `/api/me/imports/parse` | 문제 가져오기: 링크(`url`) 또는 본문(`text`)을 해석한 초안(`ImportDraft`). 저장하지 않는다. 시간당 10회·하루 30회, 임시 계정 불가 |
| `POST` | `/api/me/imports` | 초안을 내가 가져온 비공개 문제로 저장(주인만 보고 카탈로그·R2·컬렉션에 올리지 않는다, 사용자당 300개) |
| `POST` | `/api/problems/import` | 편집 권한이 있는 운영자만 사용. `X-Draft-Owner` 확인 후 `draft` 또는 본인 비공개 문제의 `ownedId`로 새 공용 문제를 만든다. 출처는 유지하고 개인 풀이 상태는 제외한다. |
| `GET` | `/api/me/imports`, `/api/me/imports/{id}` | 내가 가져온 문제 목록 / 내용(카탈로그 대신, 주인만) |
| `GET` `POST` | `/api/problems` | 문제 목록(카탈로그+내 상태를 합친 예전 형식) / 만들기 |
| `GET` `PUT` `PATCH` `DELETE` | `/api/problems/{id}` | 문제 조회 / 전체 저장 / 변경분 저장 / 삭제. 가져온 문제는 주인만(내용 수정·삭제도 주인이 한다), 남에게는 404 |
| `GET` `POST` | `/api/folders` | 폴더 목록 / 만들기 |
| `PUT` `DELETE` | `/api/folders/{id}` | 폴더 이름 바꾸기 / 삭제 (문제는 폴더 없음으로) |
| `GET` `POST` | `/api/collections` | 컬렉션 목록(문제 id 순서 포함) / 만들기 |
| `PUT` `DELETE` | `/api/collections/{id}` | 컬렉션 이름·설명 바꾸기 / 삭제 (문제는 그대로) |
| `PUT` | `/api/collections/{id}/items` | 컬렉션의 문제 목록·순서 지정 |
| `GET` `PUT` | `/api/problems/{id}/hidden` | 히든 테스트셋 읽기 / 바꾸기 (내용 해시 파일로 저장) |
| `POST` | `/api/submissions` | 코드 실행(`run`) 또는 제출 채점(`submit`)을 대기열에 넣고 id 반환 (202) |
| `GET` | `/api/submissions/{id}` | 제출 상태(queued·running·done·error), 대기 순번, 결과·점수 |
| `GET` | `/api/submissions?offset=0` | 로그인한 사용자의 채점 제출 기록을 최신순으로 20개씩 조회 (`items`, `nextOffset`) |
| `GET` | `/api/submissions/{id}/detail` | 본인 채점 제출의 당시 코드·결과·문제 제목 조회 |
| `POST` | `/api/run` | 동기 실행(스크립트용, 내부적으로 대기열 사용) |
| `GET` | `/api/health` | 상태 확인 |

신규 가입 중지 시 Google 신규 계정 콜백은 `/?auth_error=signup_closed`로 이동하고, 가입 대기 조회·가입 완료는 `403 signup_closed`를 반환합니다. 기존 회원 로그인은 유지합니다. `/api/public/config`의 `signupEnabled`로 현재 가입 허용 여부를 확인할 수 있습니다.

`PATCH /api/problems/{id}`는 `ProblemPatch`의 명시된 필드만 반영합니다. `code`·`starterCode`는 언어별로 합치고 `timer`도 함께 저장할 수 있습니다. `X-Draft-Owner` 헤더에 현재 로그인 계정 이메일을 보내야 하며, 세션과 다르면 `409 draft_owner_mismatch`입니다. 공용 필드는 기존처럼 편집 권한이 있어야 반영됩니다. 생성용 기본값은 부분 업데이트에 채우지 않습니다.
