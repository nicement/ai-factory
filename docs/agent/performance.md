# 최소 코드로 더 나은 성능

작게 만드는 것이 곧 빠르게 만드는 것이다. 아래는 계획서에서 뽑은, 코드량을 늘리지 않고 성능을 올리는 항목들이다. agent.md의 요약본이 가리키는 전문이다.

## 1. 결정은 데몬이, LLM은 생각만 한다

- 흐름(상태 전이, 배분, 작업 순서, push/PR, 정리, 한도 처리)은 결정적인 코드인 데몬이 쥔다. LLM은 계획·구현·리뷰·회고에만 쓴다 (계획서 1장).
- 이렇게 해야 재시작 복구, 비용 상한, 승인 게이트를 보장할 수 있다. LLM에게 흐름을 맡기면 같은 일을 두 번 하고, 한도를 넘기고, 승인 없이 실행한다.
- 구현: `app/daemon/machine.ts`는 순수 함수다. 전이 표는 테스트로 고정한다. 상태 변경은 이 함수를 통해서만 한다.

## 2. 의존성은 Agent SDK 하나만. 빌드도, 프레임워크도 없다

- 런타임 의존성은 Agent SDK 하나뿐이다. 그 밖에는 이미 있는 `git`과 `gh`를 쓴다 (계획서 1·2장).
- 대시보드는 Node `http` 모듈 + 정적 HTML 한 장(바닐라 JS) + SSE. 프레임워크와 빌드가 없다 (M2).
- Node 내장 타입 제거로 빌드 없이 `.ts`를 실행한다. 조건은 [M0-13]이다.
  - `package.json`에 `"type": "module"`, import 경로에 `.ts` 확장자, 타입만 가져올 때는 `import type`
  - `enum`, `namespace`, parameter property 금지
  - `tsconfig.json`: `erasableSyntaxOnly`, `verbatimModuleSyntax`, `rewriteRelativeImportExtensions` 켜기. `tsc`는 타입 검사에만 쓴다.
  - 테스트는 `node --test`로 돌린다.
- 의존성과 빌드 단계가 없을수록 설치·시작·디버깅이 빠르고, 아이맥에서 고장 날 지점이 줄어든다.

## 3. 도구는 역할별로 좁게, 프롬프트는 작게

- 역할별 도구 (계획서 10장):
  - 플래너: Read, Glob, Grep, Bash(읽기 위주) + 플래너 도구
  - 구현·수정·검증: Read, Glob, Grep, Edit, Write, Bash + 하위 세션 도구
  - 리뷰: Read, Glob, Grep, Bash + `submit_review`, `lookup_decisions`
  - 공통 금지: `git push`, `gh`, `sudo`, `rm -rf /`, `curl`/`wget`, WebFetch, WebSearch. push와 PR은 데몬만 실행한다.
- `allowedTools`는 "자동 허용"만 정할 뿐 보이는 도구를 줄이지 않는다. 보이는 도구 자체를 역할별로 줄여야 토큰과 오작동이 준다.
- `systemPrompt`는 `{ preset: 'claude_code', append: 공장 규칙 + 승인된 knowledge + rules 요약 }`이다. knowledge 주입은 승인된 항목만, 약 2천 토큰 안에서 최신순으로 넣는다 (계획서 12장). 승인되지 않은 항목은 어디에도 주입하지 않는다.
- `settingSources: ['project']`, `strictMcpConfig: true`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`로 claude.ai 커넥터 MCP를 끈다. M0에서 커넥터 0개를 확인했다.

## 4. 같은 질문은 두 번 하지 않는다

- 결정 로그가 캐시다. 세션 시작 때 해당 목표의 `active` 결정을 프롬프트에 넣고, 진행 중에는 `lookup_decisions`로 조회한다. 같은 topic은 한 번 답하면 다시 묻지 않는다 (계획서 9장).
- 되돌릴 수 있는 일은 `record_assumption`으로 가정을 기록하고 진행한다. 가정은 리뷰에서 판정한다. 막힌 작업만 멈추고, 의존 없는 작업은 계속 돈다.
- 막힘은 모아서 처리한다. rules → 캐시(결정) 순으로 먼저 풀고, 남은 것은 10분(`settings.block_batch_minutes=10`) 모았다가 플래너 run 한 번으로 넘긴다. 하위 세션은 사람에게 직접 묻지 않는다.
- 초기 rules는 권장안 그대로 쓴다: 새 의존성 금지, 포맷터·린트 설정 변경 금지, 마이그레이션 생성 금지(사람 확인).

## 5. 비용은 run 몫만 저장한다. 누적값을 합산하면 두 배가 된다

- resume한 run의 `total_cost_usd`와 `modelUsage`는 세션 누적값이다 [M0-4]. 그대로 넣고 합하면 이중 계산이 된다.
- 이 run 몫은 이 순서로 정한다 (계획서 7장).
  1. `model_usage_since_last_result`가 있으면 그 `costUSD`와 토큰 합을 쓴다 (`cost_source='since_last'`). 타입 정의에는 없어서 없을 때를 대비한다.
  2. 없으면 같은 세션의 직전 run에 기록한 `session_cost_cum_usd`와의 차를 쓴다 (`'delta'`). 첫 run이면 그대로 쓴다 (`'first'`).
  3. 중단돼서 result가 없는 run은 `cost_source='unknown'`, `cost_usd=NULL`로 둔다. 이 몫은 다음 resume run의 차에 함께 잡힐 수 있다고 화면에 표시한다.
- 토큰 컬럼은 `usage`(메인 루프만)가 아니라 `modelUsage`(이 run 몫)에서 채운다. 구독 로그인에서 이 금액은 실제 청구액이 아니라 사용량 지표다.
- 하루 예산은 SDK에 맡기지 않는다. 데몬이 `runs.cost_usd`를 직접 합산해서 공장 `daily_budget_usd`를 넘으면 새 run을 시작하지 않는다.
- 작업 예산(`maxBudgetUsd`)은 한 턴만큼 넘을 수 있다. API 호출이 끝난 뒤에 검사하기 때문에, 넘은 그 턴의 도구도 이미 실행된다. 그래서 작업 예산은 여유 있게 잡는다.

## 6. "끝났다"는 말은 믿지 않는다. verify_cmd로 확인한다

- 완료 판정은 세션이 "끝났다"고 말하는 것으로 하지 않는다. 데몬이 `verify_cmd`를 실행해 통과해야 작업이 done이 된다 (계획서 7장).
- 계획 계약이 비어 있으면 데몬이 계획을 거부한다. `acceptance`, `scope_in`·`scope_out`, `owned_paths`, `defaults`, `verify_cmd`, `topics`가 비어 있으면 안 된다.
- 병렬로 돌 수 있는 작업끼리 `owned_paths`가 겹치면 계획이 거부된다.

## 7. SQLite는 작게, 한 곳에서만 만진다

- 드라이버 코드는 `app/shared/db.ts` 한 파일에만 둔다. 필요하면 `better-sqlite3`로 바꿀 때 이 파일만 바꾼다.
- `journal_mode=WAL`은 001 마이그레이션에서 한 번 설정한다(DB 파일에 남는다). `foreign_keys`와 `busy_timeout`은 연결마다 다시 걸어야 한다. 마이그레이션 SQL에 써 두면 그 연결에만 적용된다 [M0-12].
- `open()`은 연결을 열 때마다 `new DatabaseSync(path, { timeout: 5000 })` + `PRAGMA foreign_keys = ON;`을 한다. M0에서 프로세스 4개가 1,600건을 동시에 써도 오류가 없었다. `busy_timeout=0`이면 대부분 `database is locked`였다.
- 비용은 `runs`에만 저장한다. `goals`와 `tasks`의 비용은 뷰(`v_account_usage`, `v_goal_cost`)에서 계산하므로 중복 저장하지 않는다.

## 8. 원문은 저장 전에 가리고, 뜨거운 DB에는 오래 두지 않는다

- 데몬이 메시지를 받으면 바로 `redact()`로 가린 뒤 `run_messages`에 한 행씩 넣는다. 저장 전 가리기가 원칙이다 (계획서 11A).
- 세 겹: (1) 비밀 파일 읽기 차단 — `.env*`, 키 파일, 자격증명 파일, `printenv`·`env`를 deny로 막는다. (2) 알려진 비밀 값 그대로 치환 — 환경변수 중 이름에 `TOKEN|KEY|SECRET|...`이 있고 8자 이상인 값, `gh auth token` 값, worktree의 `.env*` 값. (3) 모양으로 치환 — `sk-ant-`, `gh[pousr]_`, `github_pat_`, `AKIA`, `xox`, JWT, PRIVATE KEY 블록, URL 안 계정 정보 등. 규칙 묶음에 버전을 붙여 `runs`에 기록한다.
- 가리는 테스트는 `test/redact.test.ts`에 있다. 비밀 종류별 샘플과 가리지 말아야 할 샘플(해시, UUID, 일반 코드)을 둘 다 통과해야 한다.
- run이 끝나면 `hot`으로 바꾸고, 목표가 끝나거나 24시간이 지나면 `data/transcripts/YYYY/MM/run-<id>.jsonl.gz`로 보관 처리해 `archived`로 바꾼다. `run_messages.body`는 NULL로 만들고 메타데이터만 남긴다. DB를 작게 유지해 백업과 쿼리를 빠르게 하기 위해서다.
- 상한은 `settings.transcript_quota_gb`(기본 20GB). 80%를 넘으면 주의 신호, 95%를 넘으면 새 run을 시작하지 않는다. 자동으로 지우지 않는다.

## 9. 모델 선택만으로 성능이 정해지지 않는다

- 이 시스템은 Muse Spark 1.3 기반이다. M0/계획서 기준 1.2 대비 도구 호출은 약 20%, 토큰은 약 25% 줄었다. 모델이 좋아지면 같은 작업이 더 적은 호출과 토큰으로 끝난다.
- 그래도 실제 성능은 모델 이름만으로 정해지지 않는다. 레포 접근 권한, 지시의 명확성, PR diff 크기, 계획 계약의 완성도가 체감을 좌우한다.
- 그래서 성능을 가늠할 때는 벤치마크 숫자보다 작은 PR 하나를 실제로 돌려보는 것이 정확하다. 모든 run에 계정·공장·세션·비용·토큰이 남으므로, 돌려본 뒤에는 숫자로 비교할 수 있다.
