# AI Factory

주인의 Claude 계정 하나로 돌아가는 개인용 AI 에이전트 공장이다. 주인이 대시보드에 목표를 등록하면, 데몬이 계획을 세우고 주인이 승인한 뒤에만 실행한다. 작업 브랜치 push와 PR 생성까지 자동으로 하고, merge는 주인이 GitHub에서 직접 한다.

다른 사람에게 제공하는 제품이 아니고, 배포도 하지 않는다. Orca 같은 외부 오케스트레이터도 쓰지 않는다.

## 어떻게 돌아가는가

1. 주인이 대시보드에 목표를 등록한다. 제목, 본문, 대상 레포, 우선순위, 예산을 적는다.
2. 데몬이 규칙대로 공장 하나를 고른다. 시범은 공장 1개로 시작하고, 설정으로 공장 2개를 켤 수 있다.
3. 플래너가 계획을 세운다. 계획에는 작업 목록, 담당 범위, 검증 명령(`verify_cmd`)이 들어간다.
4. 주인이 대시보드에서 계획을 보고 승인해야 실행된다. 승인하지 않으면 실행되지 않는다.
5. 구현이 끝나면 리뷰를 거치고, `verify_cmd`가 통과해야 ready_to_merge가 된다.
6. 데몬이 작업 브랜치(`factory/<공장>/g<목표>-<이름>`)를 push하고 PR을 만든다. merge는 주인이 GitHub에서 직접 한다.

막히거나 질문이 생기면 데몬은 멈추지 않고 기록해 둔다. 막힌 일은 10분 단위로 묶어서 한 번에 처리하고, 같은 질문은 결정 캐시와 가정 기록으로 다시 묻지 않는다.

## 무엇을 하고, 무엇을 안 하는가

하는 것:

- 목표 등록, 계획 수립·승인, 구현, 리뷰, 회고
- 작업 브랜치 push와 PR 생성
- run별 비용·토큰 기록, 계정·공장·세션 추적
- 원문 가리기와 gz 보관, 백업

안 하는 것:

- merge (주인이 GitHub에서 직접 한다)
- 배포
- 무인 연속 실행 (목표는 주인이 시작하고, 끝나면 멈춘다)
- Slack, 메일, 웹 푸시 같은 외부 알림. 주의 신호는 대시보드 배지, 탭 제목의 숫자, 파비콘 점뿐이다

## 준비물

- Node 24 LTS 이상
- 주인 본인의 Claude 계정 하나, 개인 구독 로그인
- 아이맥 권장 사양: Apple M4, 24GB 메모리. 16GB 이상이면 공장 2개, 계정 전체 동시 실행 2개까지 가능하다
- `git`, `gh` (작업 브랜치 push와 PR 생성에 쓴다)

## 설치

```sh
git clone https://github.com/nicement/ai-factory.git
cd ai-factory
npm install
```

`npm install`은 아이맥에서 한다. 런타임 의존성은 `@anthropic-ai/claude-agent-sdk` 0.3.337 하나뿐이다. 빌드 과정은 없고, TypeScript는 타입 검사만 한다.

데이터베이스는 처음 실행할 때 자동으로 만든다. 마이그레이션은 `app/shared/schema/migrations/`에 순서대로 있다 (001, 002). 스키마 버전이 맞지 않으면 데몬과 대시보드는 시작을 거부한다.

아이맥 설치 경로는 계획서를 따른다 (`/Users/Shared/factory/app`, `data/factory.db` 등).

## 실행

대시보드와 데몬은 따로 뜬다.

```sh
npm run start:web     # 대시보드: http://127.0.0.1:8787
npm run start:daemon  # 데몬
```

환경 변수:

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `FACTORY_DB_PATH` | `data/factory.db` | SQLite 파일 위치 |
| `FACTORY_WEB_PORT` | `8787` | 대시보드 포트 |

대시보드는 127.0.0.1에만 바인딩된다. 외부에서 열려면 별도 조치가 필요하다.

## 대시보드 사용법

- **개요**: 주의가 필요한 항목 수, 공장 상태, 계정 사용량을 본다.
- **목표 등록**: 목표를 등록하면 draft에서 queued로 간다. 공장은 비워 두면 데몬이 고르고, 수동 지정도 된다.
- **계획 검토**: 계획의 요약, 작업 트리, `verify_cmd`, 검증 결과를 보고 승인하거나 반려한다. 승인하면 작업과 결정이 생기고 목표가 실행된다. 부분 수정 후 승인도 된다.
- **칸반**: 목표를 상태 열로 나눠 본다. ready_to_merge 열에는 merge 준비 배지가 뜬다.
- **개입함**: 질문, 막힘, knowledge 제안을 한 목록에서 본다. 오래된 순으로 정렬되고, 체크박스로 골라 한 번에 처리할 수 있다.
- **run 원문**: 가려진 메시지를 본다. 끝난 run의 원문은 gz로 보관되고, 대시보드에서 읽을 수 있다.
- **사용량·한도**: 일별·공장별·역할별 사용량, 계정 한도 상태, 한도 이력, 공장 예산을 본다.
- **운영**: Node 버전, DB 크기, 원문 용량·상한, 백업 목록을 보고, 보관·백업·원문 정리를 실행한다.
- **템플릿·첨부**: 목표 템플릿을 만들고 템플릿으로 목표를 등록한다. 첨부는 1MB까지 올릴 수 있다.
- **규칙·knowledge**: 규칙을 만들고 켜고 끈다. 승인된 knowledge만 프롬프트에 주입된다.

## 설정

대시보드 설정에서 바꾸는 것들:

- `factory2_enabled`: 공장 2 켜기. 기본값은 꺼짐이고, 시범은 공장 1개로 돈다.
- 공장별 동시 실행 수와 하루 예산
- 원문 용량 상한 (`transcript_quota_gb`, 기본 20GB). 80%에서 경고하고, 95%면 새 run을 시작하지 않는다. 자동으로 지우지는 않는다.

## 데이터와 비밀

- 모든 기록에는 Claude 계정, 공장, 세션이 남는다. 사람이 한 일에는 누가 했는지도 남는다.
- 세션 원문은 저장 전에 가린다. 비밀 값, `.env*`, `*.pem`, `*.key` 같은 비밀 파일은 읽지 않는다.
- 끝난 run의 원문은 `data/transcripts/YYYY/MM/run-<id>.jsonl.gz`로 압축 보관한다.
- 백업은 VACUUM INTO로 매일 만들고 14일간 보관한다. `~/.claude`와 `/private/tmp/claude-*`는 백업에서 제외한다.
- B 분기(credentials 파일 인증)일 때는 그 파일도 백업에서 빼고 세션이 읽지 못하게 막는다.

## 개발

```sh
npm test        # node --test — 상태 머신, 가리기, 루프, 대시보드 테스트
npm run typecheck  # tsc --noEmit — 타입 검사만, 빌드 없음
```

- 코드 파일에는 주석을 남기지 않는다. 자세한 실행 지침은 [agent.md](agent.md)를 보고, 항목별 상세는 [docs/agent/](docs/agent/)에 있다.
- 커밋 메시지와 PR 본문에는 AI가 썼다는 표시를 넣지 않는다.
- `main`이나 배포 브랜치에 직접 push하지 않는다.

## 구조

```text
app/
  shared/  db.ts, account.ts, types.ts, schema/migrations/001_init.sql, 002_init.sql
  daemon/  main.ts, machine.ts, dispatcher.ts, sessions.ts, tools.ts,
           git.ts, limits.ts, cleanup.ts, redact.ts, run_messages.ts,
           archive.ts, merge.ts, questions.ts, backup.ts, launchd.ts,
           expansion.ts, ops.ts
  web/     server.ts, api.ts, sse.ts, auth.ts, public/index.html
test/      machine, redact, migration, sessions, tools, limits, git, cleanup,
           run_messages, main, loop, dashboard, archive, merge, questions,
           ops, resume, dispatcher, expansion, m5 테스트
docs/
  agent/   performance.md, m1.md, m2.md, m3.md, m4.md, m5.md, rules.md
  ai-factory-plan.md
```

## 문서

- 최종 계획서: [docs/ai-factory-plan.md](docs/ai-factory-plan.md) — 확정된 결정, 설계 원칙, 스키마, 상태 머신, 세션 동작, 한도와 비용, 권한과 격리, 대시보드, 원문 저장, 마일스톤, 운영, 위험, 확인 항목
- 실행 지침: [agent.md](agent.md) — 계획서를 실행 지침으로 줄인 것. 계획서와 다르면 계획서가 맞다
- "최소 코드로 더 나은 성능": [docs/agent/performance.md](docs/agent/performance.md)

## 현재 상태와 한계

- M0~M5 코드가 완료됐고 테스트 125개가 통과한다.
- 아직 안 한 것: 실제 SDK 연결, 진짜 PR, 아이맥 설치. 지금까지 검증은 가짜 SDK 세션과 로컬 연습용 레포로만 했다.
- 아이맥 나머지 확인(디스크, macOS/Node 버전, 비로그인 launchd 인증, pmset)은 확인 불가로 남아 있다. launchd 분기(A~D)는 TBD이고, 어느 분기도 가정하지 않는다. 분기가 정해지면 그때 설치한다.
- 대시보드는 진짜 GitHub PR의 CI 상태를 볼 수 없어서, PR 카드에 "CI 상태는 GitHub에서 확인"이라고 표시한다.
- 원문 검색은 계획서에서 "나중"으로 분류돼서 아직 없다.
