# AI Factory — agent.md

> 최종 계획서: `docs/ai-factory-plan.md` (직접 구현안, 개정 3)
> 이 파일은 계획서를 실행 지침으로 줄인 것이다. 계획서와 다르면 계획서가 맞다.

## 이 프로젝트가 뭔가

- Orca 없이 직접 구현하는 개인용 AI 에이전트 공장. 대시보드 웹 + SQLite + Claude Code 계정.
- 주인이 대시보드에 목표를 등록하면 데몬이 규칙대로 공장을 고르고, 플래너가 계획을 세우고, 주인이 승인해야 실행한다.
- 자동 범위는 작업 브랜치 push와 PR 생성까지. merge는 주인이 GitHub에서 직접 한다. 배포는 범위 밖이다.
- 스택: TypeScript, Node 24 LTS, `@anthropic-ai/claude-agent-sdk` 0.3.337 고정, `node:sqlite`.
- 계정: 주인 본인의 Claude 계정 하나, 개인 구독 로그인. 다른 사람에게 제공하는 제품이 아니다 (계획서 13장).

## 현재 상태

- M0 사전 확인: 다른 Mac에서 완료. 아이맥은 Apple M4, 24GB 메모리 확인됨.
- 아이맥 나머지 확인(디스크, macOS/Node 버전, 비로그인 launchd 인증, pmset)은 확인 불가로 남음. launchd 분기는 TBD — 어느 분기(A~D)도 가정하지 않는다.
- M1 진행 중. 코어(세션·도구·git·한도·정리·원문 저장·진입점)는 구현했고 테스트 61개가 통과한다.
  데몬 배분·실행 루프(`main.ts`)도 구현했고, 가짜 SDK로 연습용 레포 통합 검증을 통과했다.
  남은 것은 실제 SDK 연결과 아이맥 설치, GitHub push다. 아이맥 설치는 아직 없다.
- 시범은 공장 1개로 시작한다. 24GB(16GB 이상 분기)라 공장 2개, 계정 전체 동시 실행 2개까지는 갈 수 있지만, M4에서 확장한다.

## 디렉터리 (계획서 3.1)

```text
app/
  shared/  db.ts, account.ts, types.ts, schema/migrations/001_init.sql
  daemon/  main.ts, machine.ts, dispatcher.ts, sessions.ts, tools.ts,
           git.ts, limits.ts, cleanup.ts, redact.ts, run_messages.ts
  web/     (M2: server.ts, api.ts, sse.ts, auth.ts, public/index.html)
test/      machine.test.ts, redact.test.ts, migration.test.ts, sessions.test.ts,
           tools.test.ts, limits.test.ts, git.test.ts, cleanup.test.ts,
           run_messages.test.ts, main.test.ts, loop.test.ts
```

아이맥 설치 경로는 계획서 3.1을 따른다 (`/Users/Shared/factory/app`, `data/factory.db` 등). 이 워크스페이스는 스캐폴드만 둔다.

## M1 범위 (계획서 14장)

완료 기준: sqlite3로 넣고 승인한 목표 1개가 연습용 레포에서 PR까지 간다. 모든 run에 계정·공장·세션이 남고, 모든 메시지가 가려진 상태로 저장되며 fixture 테스트를 통과한다. 규칙을 어긴 push는 거부된다.

- [x] SDK 버전 고정 (0.3.337), 001 마이그레이션, `db.ts` (연결별 PRAGMA)
- [x] 상태 머신 순수 함수 (`app/daemon/machine.ts`), 배분 규칙 (`dispatcher.ts`)과
      배분·실행 루프 (`main.ts`: queued → dispatch → planning → plan_review → running →
      reviewing → ready_to_merge, pause/cancel/limited은 상태 머신으로 처리)
- [x] 계정 키·대조 (`app/shared/account.ts`), 원문 가리기 (`app/daemon/redact.ts`) + 테스트
- [x] 001 중복 컬럼 수정 (2026-12-10): 원문 계획서에 `claude_accounts.org_name`이 두 번 나와서
      마이그레이션이 실패했다. 주석이 붙은 행만 남기고 평범한 행 하나를 지웠다.
      `docs/ai-factory-plan.md` 원문은 바꾸지 않았다. 마이그레이션 테스트 3개 추가.
      추가로 발견: `PRAGMA journal_mode=WAL`은 트랜잭션 안에서 바꿀 수 없어서 파일 DB에서
      실패한다. `db.ts`의 `applyMigration`이 PRAGMA 행을 트랜잭션 밖에서 먼저 실행한다.
- [x] 데몬 진입점 (`main.ts`: 스키마 버전 게이트, USER 준비, 배분·실행 루프)
- [x] 코드에서 주석 제거 (2026-12-10): `app/`과 `test/`의 `.ts` 파일과 `001_init.sql`에서
      주석을 모두 지웠다. 문자열 안에 있는 `//`(URL, 가리기 패턴, 테스트 문자열)는 주석이
      아니라서 그대로 둔다. TODO 주석은 남기지 않는다. 배분·실행 루프 TODO는 `main.ts`에
      구현했고, gz 보관은 M3이라 `run_messages.ts`의 `archiveRun`이 `{ok:false, reason:'m3_todo'}`를
      돌려주는 명시적인 런타임 표시로 남아 있다. 제거 뒤 `node --test` 54개 통과.
- [x] 세션 어댑터 (`sessions.ts`: query() 주입, accountInfo 대조, run 몫 비용
      since_last → delta → first, 중단 시 unknown, runs 기록)
- [x] 도구 검증 (`tools.ts`: 계획 계약 검증, owned_paths 겹침, 브랜치 규칙
      `factory/<공장>/g<목표>-`, PR base 고정, 목표당 PR 하나, 리뷰 검증)
- [x] git (`git.ts`: worktree 생성 명령, push/PR은 데몬만), 한도 (`limits.ts`: 한도 신호 3가지,
      429는 신호 아님, 하루 예산, 자동 재개 최대 3회), 정리 (`cleanup.ts`: cwd 기반 고아 정리,
      CLI 원문 위치), 원문 저장 (`run_messages.ts`: 가린 뒤 저장, hot 전환, gz 보관은 M3)
- [x] M1 완료 기준의 통합 검증 (2026-12-10): 가짜 SDK 세션으로 로컬 연습용 레포
      (`/tmp` 아래 bare origin + clone)에서 "README 한 줄 수정" 목표를 계획 승인부터
      PR까지 돌렸다. planner → implement → review 3개 run이 계정 확인을 통과했고,
      `factory/f1/g1-readme-line` 브랜치에 커밋이 생기고 verify_cmd를 통과해
      ready_to_merge가 됐다. PR payload(`gh pr create` 명령과 base main)는 기록만 하고
      실제 push/PR 호출은 하지 않았다. origin에는 main만 남았다.
      `test/loop.test.ts` 7개 추가, 전체 `node --test` 61개 통과.
      마이그레이션 재확인: 임시 DB에 깨끗하게 적용되고 스키마 버전 1, 테이블 20개, 뷰 2개,
      `claude_accounts.org_name`은 정확히 1개다. 아직 안 한 것: 실제 SDK 연결, 진짜 PR,
      대시보드 M2, M3, M4, M5, 아이맥 설치, GitHub push.

## 최소 코드로 더 나은 성능

작게 만드는 것이 곧 빠르게 만드는 것이다. 아래는 계획서에서 뽑은, 코드량을 늘리지 않고 성능을 올리는 항목들이다.

### 1. 결정은 데몬이, LLM은 생각만 한다

- 흐름(상태 전이, 배분, 작업 순서, push/PR, 정리, 한도 처리)은 결정적인 코드인 데몬이 쥔다. LLM은 계획·구현·리뷰·회고에만 쓴다 (계획서 1장).
- 이렇게 해야 재시작 복구, 비용 상한, 승인 게이트를 보장할 수 있다. LLM에게 흐름을 맡기면 같은 일을 두 번 하고, 한도를 넘기고, 승인 없이 실행한다.
- 구현: `app/daemon/machine.ts`는 순수 함수다. 전이 표는 테스트로 고정한다. 상태 변경은 이 함수를 통해서만 한다.

### 2. 의존성은 Agent SDK 하나만. 빌드도, 프레임워크도 없다

- 런타임 의존성은 Agent SDK 하나뿐이다. 그 밖에는 이미 있는 `git`과 `gh`를 쓴다 (계획서 1·2장).
- 대시보드는 Node `http` 모듈 + 정적 HTML 한 장(바닐라 JS) + SSE. 프레임워크와 빌드가 없다 (M2).
- Node 내장 타입 제거로 빌드 없이 `.ts`를 실행한다. 조건은 [M0-13]이다.
  - `package.json`에 `"type": "module"`, import 경로에 `.ts` 확장자, 타입만 가져올 때는 `import type`
  - `enum`, `namespace`, parameter property 금지
  - `tsconfig.json`: `erasableSyntaxOnly`, `verbatimModuleSyntax`, `rewriteRelativeImportExtensions` 켜기. `tsc`는 타입 검사에만 쓴다.
  - 테스트는 `node --test`로 돌린다.
- 의존성과 빌드 단계가 없을수록 설치·시작·디버깅이 빠르고, 아이맥에서 고장 날 지점이 줄어든다.

### 3. 도구는 역할별로 좁게, 프롬프트는 작게

- 역할별 도구 (계획서 10장):
  - 플래너: Read, Glob, Grep, Bash(읽기 위주) + 플래너 도구
  - 구현·수정·검증: Read, Glob, Grep, Edit, Write, Bash + 하위 세션 도구
  - 리뷰: Read, Glob, Grep, Bash + `submit_review`, `lookup_decisions`
  - 공통 금지: `git push`, `gh`, `sudo`, `rm -rf /`, `curl`/`wget`, WebFetch, WebSearch. push와 PR은 데몬만 실행한다.
- `allowedTools`는 "자동 허용"만 정할 뿐 보이는 도구를 줄이지 않는다. 보이는 도구 자체를 역할별로 줄여야 토큰과 오작동이 준다.
- `systemPrompt`는 `{ preset: 'claude_code', append: 공장 규칙 + 승인된 knowledge + rules 요약 }`이다. knowledge 주입은 승인된 항목만, 약 2천 토큰 안에서 최신순으로 넣는다 (계획서 12장). 승인되지 않은 항목은 어디에도 주입하지 않는다.
- `settingSources: ['project']`, `strictMcpConfig: true`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`로 claude.ai 커넥터 MCP를 끈다. M0에서 커넥터 0개를 확인했다.

### 4. 같은 질문은 두 번 하지 않는다

- 결정 로그가 캐시다. 세션 시작 때 해당 목표의 `active` 결정을 프롬프트에 넣고, 진행 중에는 `lookup_decisions`로 조회한다. 같은 topic은 한 번 답하면 다시 묻지 않는다 (계획서 9장).
- 되돌릴 수 있는 일은 `record_assumption`으로 가정을 기록하고 진행한다. 가정은 리뷰에서 판정한다. 막힌 작업만 멈추고, 의존 없는 작업은 계속 돈다.
- 막힘은 모아서 처리한다. rules → 캐시(결정) 순으로 먼저 풀고, 남은 것은 10분(`settings.block_batch_minutes=10`) 모았다가 플래너 run 한 번으로 넘긴다. 하위 세션은 사람에게 직접 묻지 않는다.
- 초기 rules는 권장안 그대로 쓴다: 새 의존성 금지, 포맷터·린트 설정 변경 금지, 마이그레이션 생성 금지(사람 확인).

### 5. 비용은 run 몫만 저장한다. 누적값을 합산하면 두 배가 된다

- resume한 run의 `total_cost_usd`와 `modelUsage`는 세션 누적값이다 [M0-4]. 그대로 넣고 합하면 이중 계산이 된다.
- 이 run 몫은 이 순서로 정한다 (계획서 7장).
  1. `model_usage_since_last_result`가 있으면 그 `costUSD`와 토큰 합을 쓴다 (`cost_source='since_last'`). 타입 정의에는 없어서 없을 때를 대비한다.
  2. 없으면 같은 세션의 직전 run에 기록한 `session_cost_cum_usd`와의 차를 쓴다 (`'delta'`). 첫 run이면 그대로 쓴다 (`'first'`).
  3. 중단돼서 result가 없는 run은 `cost_source='unknown'`, `cost_usd=NULL`로 둔다. 이 몫은 다음 resume run의 차에 함께 잡힐 수 있다고 화면에 표시한다.
- 토큰 컬럼은 `usage`(메인 루프만)가 아니라 `modelUsage`(이 run 몫)에서 채운다. 구독 로그인에서 이 금액은 실제 청구액이 아니라 사용량 지표다.
- 하루 예산은 SDK에 맡기지 않는다. 데몬이 `runs.cost_usd`를 직접 합산해서 공장 `daily_budget_usd`를 넘으면 새 run을 시작하지 않는다.
- 작업 예산(`maxBudgetUsd`)은 한 턴만큼 넘을 수 있다. API 호출이 끝난 뒤에 검사하기 때문에, 넘은 그 턴의 도구도 이미 실행된다. 그래서 작업 예산은 여유 있게 잡는다.

### 6. "끝났다"는 말은 믿지 않는다. verify_cmd로 확인한다

- 완료 판정은 세션이 "끝났다"고 말하는 것으로 하지 않는다. 데몬이 `verify_cmd`를 실행해 통과해야 작업이 done이 된다 (계획서 7장).
- 계획 계약이 비어 있으면 데몬이 계획을 거부한다. `acceptance`, `scope_in`·`scope_out`, `owned_paths`, `defaults`, `verify_cmd`, `topics`가 비어 있으면 안 된다.
- 병렬로 돌 수 있는 작업끼리 `owned_paths`가 겹치면 계획이 거부된다.

### 7. SQLite는 작게, 한 곳에서만 만진다

- 드라이버 코드는 `app/shared/db.ts` 한 파일에만 둔다. 필요하면 `better-sqlite3`로 바꿀 때 이 파일만 바꾼다.
- `journal_mode=WAL`은 001 마이그레이션에서 한 번 설정한다(DB 파일에 남는다). `foreign_keys`와 `busy_timeout`은 연결마다 다시 걸어야 한다. 마이그레이션 SQL에 써 두면 그 연결에만 적용된다 [M0-12].
- `open()`은 연결을 열 때마다 `new DatabaseSync(path, { timeout: 5000 })` + `PRAGMA foreign_keys = ON;`을 한다. M0에서 프로세스 4개가 1,600건을 동시에 써도 오류가 없었다. `busy_timeout=0`이면 대부분 `database is locked`였다.
- 비용은 `runs`에만 저장한다. `goals`와 `tasks`의 비용은 뷰(`v_account_usage`, `v_goal_cost`)에서 계산하므로 중복 저장하지 않는다.

### 8. 원문은 저장 전에 가리고, 뜨거운 DB에는 오래 두지 않는다

- 데몬이 메시지를 받으면 바로 `redact()`로 가린 뒤 `run_messages`에 한 행씩 넣는다. 저장 전 가리기가 원칙이다 (계획서 11A).
- 세 겹: (1) 비밀 파일 읽기 차단 — `.env*`, 키 파일, 자격증명 파일, `printenv`·`env`를 deny로 막는다. (2) 알려진 비밀 값 그대로 치환 — 환경변수 중 이름에 `TOKEN|KEY|SECRET|...`이 있고 8자 이상인 값, `gh auth token` 값, worktree의 `.env*` 값. (3) 모양으로 치환 — `sk-ant-`, `gh[pousr]_`, `github_pat_`, `AKIA`, `xox`, JWT, PRIVATE KEY 블록, URL 안 계정 정보 등. 규칙 묶음에 버전을 붙여 `runs`에 기록한다.
- 가리는 테스트는 `test/redact.test.ts`에 있다. 비밀 종류별 샘플과 가리지 말아야 할 샘플(해시, UUID, 일반 코드)을 둘 다 통과해야 한다.
- run이 끝나면 `hot`으로 바꾸고, 목표가 끝나거나 24시간이 지나면 `data/transcripts/YYYY/MM/run-<id>.jsonl.gz`로 보관 처리해 `archived`로 바꾼다. `run_messages.body`는 NULL로 만들고 메타데이터만 남긴다. DB를 작게 유지해 백업과 쿼리를 빠르게 하기 위해서다.
- 상한은 `settings.transcript_quota_gb`(기본 20GB). 80%를 넘으면 주의 신호, 95%를 넘으면 새 run을 시작하지 않는다. 자동으로 지우지 않는다.

### 9. 모델 선택만으로 성능이 정해지지 않는다

- 이 시스템은 Muse Spark 1.3 기반이다. M0/계획서 기준 1.2 대비 도구 호출은 약 20%, 토큰은 약 25% 줄었다. 모델이 좋아지면 같은 작업이 더 적은 호출과 토큰으로 끝난다.
- 그래도 실제 성능은 모델 이름만으로 정해지지 않는다. 레포 접근 권한, 지시의 명확성, PR diff 크기, 계획 계약의 완성도가 체감을 좌우한다.
- 그래서 성능을 가늠할 때는 벤치마크 숫자보다 작은 PR 하나를 실제로 돌려보는 것이 정확하다. 모든 run에 계정·공장·세션·비용·토큰이 남으므로, 돌려본 뒤에는 숫자로 비교할 수 있다.

## 작업 규칙

- 코드 파일(`app/`과 `test/`의 `.ts`, `001_init.sql`)에는 주석을 남기지 않는다.
  `//`, `/* */`, `--` 주석 금지. 문자열 안에 있는 `//`는 주석이 아니므로 둔다.
  설명이 필요하면 이 파일(agent.md)이나 계획서에 prose로 남긴다. TODO 주석도 코드에
  남기지 않는다. 구현하거나, 명시적인 런타임 표시로 바꾸거나, 이 파일에 기록한다.
- 커밋 메시지와 PR 본문에는 AI가 썼다는 표시를 넣지 않는다. "Generated by",
  "Written by AI", "Co-Authored-By" AI 등 AI 작성 표시 금지.

## 하면 안 되는 것

- 무인 연속 실행 금지. 목표는 주인이 "시작"을 누르고 계획을 승인해야 실행되고, 끝나면 멈춘다. 다음 목표로 자동으로 넘어가지 않는다 (계획서 13장).
- `bypassPermissions` 금지. 격리된 컨테이너/VM에서만 쓰라고 되어 있고, prompt injection을 막아 주지 않는다.
- 비밀 파일을 읽지 않는다. `.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `.credentials.json`, `secrets/**`, `/Users/Shared/factory/**`는 deny다. 비밀 변수는 SDK env로 넘기지 않는다. 넘기는 것은 `PATH`, `HOME`, `LANG`, `USER`(필수), `ENABLE_CLAUDEAI_MCP_SERVERS=false`뿐이다. setup-token 분기(3.3 C)가 정해지면 `CLAUDE_CODE_OAUTH_TOKEN`을 더한다.
- 다른 계정으로 넘기지 않는다. 한도에 걸리면 정지하고, 자동 재개는 최대 3회, 그 뒤에는 `waiting_human`이다.
- `main`/`배포` 브랜치에 직접 push하지 않는다. merge는 브랜치 보호(리뷰 필수, 직접 push 금지)로 막고, 사람이 GitHub에서 직접 한다.

## 검증 방법

```sh
npm test        # node --test test/ — 상태 머신, 가리기 테스트
npm run typecheck  # tsc --noEmit — 타입 검사만, 빌드 없음
```

- `npm install`은 아이맥에서 한다. SDK 0.3.337이 고정되어 있다.
- 통합 검증은 연습용 레포에서 "README 한 줄 수정" 목표를 계획 승인부터 PR까지 돌려서 한다. 완료 확인은 화면과 PR로 한다. API 200만으로 완료로 보지 않는다 (계획서 15장).
