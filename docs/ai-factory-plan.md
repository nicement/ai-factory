AI factory 최종 계획서 (직접 구현안)

작성: ARCHITECT · 2026-12-10 (개정 2: 대시보드 결정과 세션 원문 저장 반영) · 상태: 계획만 있음. 코드, 설치, 실행은 아직 하지 않았습니다.

개정 2에서 바뀐 곳: 0장(결정 3줄 추가), 3.1(transcripts 디렉터리), 5장(run_messages 추가, runs에 원문 컬럼 추가), 10장(비밀 파일 읽기 금지), 11장(MVP 범위, 주의 신호, run 원문 화면), 11A장(세션 원문 저장, 새로 추가), 14장(마일스톤), 16장(백업과 디스크), 17·18장(위험과 미확인).
고도화 후보 전체는 plans/ai-factory-dashboard-upgrades.md에 있습니다.

개정 3 (2026-12-10, M0 결과 반영)





근거 문서: /Users/hkyoo/.orca/bots/fullstack/reports/ai-factory-m0-results.md의 "계획서를 고쳐야 할 점" 17건. 아래 본문에서 [M0-n] 표시가 그 항목 번호입니다.



바뀐 곳: 2장, 3.2와 3.3(인증과 아이맥 분기, 3.3은 새로 추가), 4.2(계정 확인), 4.3, 5장(DDL과 PRAGMA), 14장(M0·M1·M3 범위), 7장(비용, 예산, 한도, 종료 정리), 10장(SDK 옵션, 거부 기록), 11.3, 11A(CLI 쪽 원문, 메시지 종류, 용량), 13장(법률 원문), 15·16·17·18·19장



아이맥 항목은 아직 확인하지 못했습니다(사양, 비로그인 launchd 인증, pmset). 결과에 따라 달라지는 부분은 3.3 분기표에 모았습니다.



0. 확정된 결정







항목



결정





방식



Orca를 쓰지 않고 직접 구현합니다. 구성은 대시보드 웹, SQLite, Claude Code 계정입니다





스택



TypeScript. Node, Agent SDK, node:sqlite





계정과 과금



주인 본인의 Claude 계정 하나. 개인 구독으로 로그인합니다





공장



공장 1개로 시범 운영한 뒤 최대 2개까지 늘립니다. 계정이 하나라서 공장은 데몬 안의 논리 단위입니다





목표 접수



주인이 대시보드 한 곳에 등록하면 데몬이 규칙대로 공장을 고릅니다





계획 승인



플래너가 계획을 세우면 주인이 대시보드에서 승인해야 실행합니다





하위 세션 정책



되돌릴 수 있는 일은 가정을 기록하고 진행합니다. 가정은 리뷰에서 판정합니다. 막힌 작업은 10분 동안 모았다가 처리합니다. 초기 rules는 권장안을 씁니다





자동으로 하는 범위



작업 브랜치 push와 PR 생성까지. merge는 주인이 GitHub에서 직접 합니다. 배포는 이 시스템의 범위가 아닙니다





이력 추적



모든 이력에 실행한 Claude 계정, 공장, 세션을 남깁니다. 사람의 행동(등록, 승인, 답변)도 누가 했는지 남깁니다





대시보드 MVP 범위



M2는 3일, MVP는 약 2.5주로 유지합니다. 고도화 기능은 3일 안에 들어가는 것만 MVP에 넣고, 통합 개입함을 가장 먼저 합니다(11.0)





알림



(2026-12-23 변경: 웹 푸시는 기기별로 켤 수 있습니다.) Slack, ntfy, 메일은 쓰지 않습니다. 대시보드 안에 주의 신호(배지, 탭 제목의 개수, 파비콘 점)를 둡니다. 의존성은 없습니다





세션 출력



전체 원문을 저장합니다(run_messages). 저장하기 전에 비밀값을 가리고, 끝난 run은 압축 파일로 옮깁니다(11A)

1. 설계 원칙





흐름은 결정적인 코드(데몬)가 쥡니다. 상태 전이, 배분, 작업 순서, push와 PR, 정리, 한도 처리가 여기에 속합니다. LLM은 계획, 구현, 리뷰, 회고에만 씁니다. 이렇게 해야 재시작 복구, 비용 상한, 승인 게이트를 보장할 수 있습니다.



하위 세션은 질문하지 않습니다. 가정을 기록하고 진행하거나, 자기 작업만 멈춥니다. 플래너는 정해진 때에 묶어서 한 번 깨웁니다.



사람이 시작하고, 끝나면 멈춥니다. 무인으로 연속 실행하지 않습니다. 개인 구독의 이용 조건 위험을 줄이기 위해서입니다(13장).



의존성은 최소로 둡니다. 런타임 의존성은 Agent SDK와 zod 두 개뿐입니다(2026-12-14 변경: zod 추가). 그 밖에는 이미 있는 git과 gh를 씁니다.

2. 기술 스택







영역



선택



근거와 주의





런타임



Node 24 LTS(M0 실측 v24.22.1), TypeScript



Node 내장 타입 제거로 빌드 없이 .ts를 실행합니다. 이 방식이 동작하는 조건은 M0에서 확인했습니다 [M0-13]





에이전트



@anthropic-ai/claude-agent-sdk의 query(). 버전을 고정합니다(후보 0.3.337, 확정은 M1)



canUseTool, createSdkMcpServer·tool(같은 프로세스 안의 MCP), resume·forkSession, maxBudgetUsd, abortController, settingSources, strictMcpConfig, tools, systemPrompt preset+append를 씁니다. 결과 메시지에서 session_id, total_cost_usd, modelUsage, model_usage_since_last_result를 받습니다 (SDK TS 레퍼런스). SDK는 자체 번들 CLI(0.3.337 기준 2.1.337)로 돕니다. 로컬 claude와 버전이 다를 수 있습니다 [M0-3]





DB



node:sqlite



Release candidate 단계이고, v22.13부터 플래그 없이 씁니다 (Node 문서). 드라이버를 쓰는 코드는 shared/db.ts 한 파일에 모아, 필요하면 better-sqlite3로 바꿉니다. M0에서 프로세스 4개가 1,600건을 동시에 써도 오류가 없었습니다(WAL, busy_timeout=5000). busy_timeout=0이면 대부분 database is locked가 났습니다

.ts를 빌드 없이 실행하는 조건 [M0-13]





package.json에 "type": "module"을 둡니다. 기본값인 commonjs면 import가 든 .ts가 실패합니다.



import 경로에 .ts 확장자를 붙이고, 타입만 가져올 때는 import type을 씁니다.



enum, namespace, parameter property는 쓰지 않습니다.



tsconfig는 erasableSyntaxOnly, verbatimModuleSyntax, rewriteRelativeImportExtensions를 켭니다. tsc는 타입 검사에만 씁니다.



테스트는 node --test로 돌립니다. *.test.ts를 자동으로 찾습니다.
| 대시보드 | Node http 모듈, 정적 HTML 한 장(바닐라 JS), SSE | 프레임워크와 빌드가 없습니다 |
| Git과 PR | git, gh CLI | 이미 있는 도구입니다 |

Rust는 검토했지만 쓰지 않습니다.





공식 SDK는 TS와 Python만 있습니다(overview).



Rust로 가면 위 SDK 기능을 CLI 플래그와 별도 MCP 서버로 직접 다시 만들어야 합니다.



반면 아이맥 규모에서 얻는 것(데몬 메모리 수십 MB)은 작습니다.

3. 구조

3.1 디렉터리

/Users/Shared/factory/                  소유: macOS 사용자 factory (0750)
  app/
    shared/  db.ts, schema/migrations/NNN_*.sql, types.ts, account.ts
    daemon/  main.ts, dispatcher.ts, machine.ts, sessions.ts, tools.ts, git.ts, limits.ts, cleanup.ts
    web/     server.ts, api.ts, sse.ts, auth.ts, public/index.html
    test/    *.test.ts (node:test)
  data/factory.db (+ -wal, -shm)
  data/transcripts/YYYY/MM/run-<id>.jsonl.gz   끝난 run의 세션 원문 (11A, 쓴 뒤 바꾸지 않음)
  backups/  factory-YYYYMMDD.db (14일 보관)
  logs/     daemon.log, web.log (newsyslog로 회전)
  knowledge/ (없음 — 공유 메모리는 DB에 둡니다)
/Users/factory/factory/
  repos/<owner>__<repo>/                기준 clone (fetch와 읽기만)
  worktrees/f<factory>-g<goal>-t<task>/ 작업별 worktree

3.2 프로세스





macOS 사용자 하나(factory)





계정이 하나라 사용자를 나눌 필요가 없습니다.



주인 개인 홈, 키체인, ssh와 분리하려고 전용 사용자를 둡니다.



Claude 로그인과 gh 로그인은 이 사용자 안에서 한 번 합니다.



factory-web: 대시보드와 API입니다. 마이그레이션도 시작할 때 이 프로세스가 실행합니다.



factory-daemon: 배분기, 공장 슬롯 N개, 상태 머신입니다. 작업 하나마다 query()를 하나씩 띄우고, 그때 SDK가 claude 하위 프로세스를 만듭니다.



launchd





/Library/LaunchDaemons/kr.spodia.factory.web.plist와 kr.spodia.factory.daemon.plist를 둡니다.



각각 UserName=factory, RunAtLoad, KeepAlive, ThrottleInterval 30, 로그 경로를 지정합니다.



전원 설정은 pmset -a sleep 0 disksleep 0 autorestart 1입니다(아이맥 확인 전, 3.3).



SDK에 넘기는 환경변수에는 USER가 반드시 있어야 합니다. 없으면 키체인 인증을 찾지 못해 "Not logged in"이 됩니다(M0 실측). 데몬은 launchd가 넘겨 주는 환경에 기대지 않고, USER: os.userInfo().username을 직접 채웁니다 [M0-1].



로그인하지 않은 사용자에서 인증이 되는지는 아이맥에서 확인합니다(3.3 분기표).

3.3 아이맥 확인 결과에 따른 분기 (미확인, M0 결과 문서 8~10절의 절차로 확인)







확인 항목



결과



계획





메모리



8GB



공장 1개, 동시 실행 1개. 검증 작업(dev 서버)이 돌 때는 다른 작업을 시작하지 않습니다









16GB 이상



공장 2개, 계정 전체 동시 실행 2개. Claude 하위 프로세스 하나는 약 210~270MB였습니다(M0 실측, 다른 Mac)





비로그인 launchd 인증



A·A′ 키체인 성공(재부팅 후 아무도 로그인하지 않아도 됨)



계획대로 LaunchDaemon(UserName=factory)을 씁니다









B 성공(SSH 로그인으로 ~/.claude/.credentials.json(0600)에 저장되고 그 파일로 인증됨)



LaunchDaemon을 그대로 씁니다. 이 파일은 백업 대상에서 빼고, 세션이 읽지 못하게 deny합니다(10장). 로그인 만료(credential_expires_at) 전에 다시 로그인하라는 주의 신호를 띄웁니다









C 성공(claude setup-token이 출력한 1년짜리 OAuth 토큰. 문서에 "CI·스크립트용"으로 나옵니다)



토큰을 factory만 읽을 수 있는 파일(0600)에 두고, 데몬이 읽어 env.CLAUDE_CODE_OAUTH_TOKEN으로 넘깁니다. 토큰 값은 11A.2의 "알려진 비밀 값"에 넣습니다. 이때 accountInfo()에 email이 나오는지 확인합니다. 나오지 않으면 4.2의 run별 계정 확인을 "데몬 시작 시 auth status 확인 + 토큰 지문(sha256 앞 8자) 대조"로 바꿉니다









D만 성공(자동 로그인)



factory 사용자를 자동 로그인시키고, plist를 ~factory/Library/LaunchAgents/로 옮깁니다(launchctl bootstrap gui/<uid>). 아이맥 화면은 잠금 화면으로 둡니다









모두 실패



시범 운영을 보류하고 주인에게 올립니다(API 키 전환은 주인이 이미 고르지 않은 선택지입니다)





pmset



sleep 0, autorestart 1 적용 가능



계획대로 합니다









정전 뒤 자동 부팅이 지원되지 않음



정전 뒤에는 수동으로 켜야 합니다. 개요 화면에 "마지막 하트비트" 경고를 띄웁니다

4. 계정과 행위자 추적

4.1 무엇을 남기나





"누가 실행했나"의 단위는 실행(run) 한 번입니다. run은 query() 호출 한 번이며 resume도 포함합니다.



run마다 그 순간의 Claude 계정, 공장, SDK 세션 id, 역할을 기록합니다.



다른 모든 에이전트 이력은 run_id를 참조합니다. 대상은 events, decisions, blocks, artifacts, 리뷰 판정, knowledge 제안, human_requests 생성입니다.





계정이 resume 사이에 바뀌어도 run 단위로 정확히 남습니다.



사람의 행동은 operators를 참조합니다. 대상은 목표 등록과 수정, 계획 승인·반려, 질문 답변, 제어, 규칙과 공유 메모리 승인입니다. 같은 행동은 events에도 actor_type='human'으로 한 줄씩 남습니다.



데몬의 자체 행동(배분, 규칙 자동 답변, push, PR 생성, 정리)은 actor_type='daemon'으로 남깁니다. 에이전트 도구를 거쳐 실행한 push와 PR은 그 도구를 부른 run_id도 함께 남깁니다.

4.2 실제 로그인 계정 확인 방법 (M0 반영 [M0-1·2·3·17])

두 가지를 나눠서 씁니다. 계정 등록은 데몬이 시작할 때 CLI로, run마다의 대조는 SDK로 합니다. SDK의 accountInfo()에는 조직 id가 없어서 계정 키를 SDK만으로는 만들 수 없기 때문입니다.





데몬 시작 시 등록 (CLI)





SDK에 번들된 CLI 바이너리(node_modules/@anthropic-ai/claude-agent-sdk-<platform>/claude)로 auth status --json을 실행합니다. 이 명령은 공식 문서에 있습니다(cli-reference). 환경에는 USER를 넣습니다.



받는 값: loggedIn, authMethod(none·claude.ai·oauth_token·api_key·api_key_helper·third_party), email, orgId(UUID), orgName, subscriptionType(예: max), planTier(예: max_5x), loginExpiresAt



이 값으로 claude_accounts를 등록하거나 갱신합니다. account_key = lower(email) || '|' || orgId입니다.



loggedIn=false이면 데몬은 run을 하나도 시작하지 않고, 개요에 "로그인 필요" 주의 신호를 띄웁니다.



run마다 대조 (SDK)





run이 시작되면 query()가 돌려준 Query 객체의 accountInfo()를 한 번 부릅니다.



받는 값(0.3.337 실측): email, organization(조직 표시명, id가 아님), subscriptionType(예: "Claude Max". CLI 값과 표기가 다릅니다), apiProvider. 구독 로그인에서는 tokenSource와 apiKeySource가 비어 있습니다 (sdk.d.ts 0.3.337)



email이 없으면 미인증으로 봅니다. 미인증이면 tokenSource:"none"이 옵니다. 이때 run을 바로 중단하고(비용 0), 공장을 paused로 두고, human_requests(account_mismatch)에 "로그인 필요"를 올립니다.



대조 규칙: email이 같고(대소문자 무시) organization이 기대 계정의 org_name과 같아야 통과입니다. 다르면 그 run을 중단하고, 공장을 paused로 두고, events(kind='account_mismatch')와 개입함 항목을 만듭니다.



통과하면 runs.claude_account_id와 account_verified=1을 기록합니다.



예전에 보고됐던 subscriptionType: "Claude API" 버그는 0.3.337에서 재현되지 않았습니다. 그래도 식별에는 쓰지 않고 참고 값으로만 저장합니다.



로그인 만료: 결과 메시지의 credential_expires_at이 CLI의 loginExpiresAt과 같은 값입니다. run이 끝날 때마다 claude_accounts.login_expires_at을 갱신하고, 7일 안이면 주의 신호를 띄웁니다.



버전: runs.cli_version은 init 메시지의 claude_code_version에서 받습니다. 로컬 claude --version을 쓰지 않습니다.



비밀은 저장하지 않습니다. 토큰, 키, 쿠키는 저장하지 않고, 이메일·조직 id와 이름·방식만 저장합니다.



분기: 인증 방식이 setup-token(3.3의 C)으로 정해지고 그때 accountInfo()에 email이 없으면, 2번을 "토큰 지문 대조"로 바꿉니다(3.3).

4.3 사람 식별





대시보드는 tailscale serve 뒤에서만 엽니다.



operators는 운영자별 고정 토큰 쿠키로 구분하고, 토큰의 해시만 저장합니다. tailscale serve의 신원 헤더(Tailscale-User-Login)는 직접 접속으로 위조할 수 있어 화면 표시에만 씁니다(11.3) [M0-14].



쓰기 API는 모두 operator_id를 필수로 받습니다.

5. 최종 스키마 DDL

PRAGMA는 연결마다 설정합니다 [M0-12]





journal_mode=WAL은 DB 파일에 남으므로 001 마이그레이션에서 한 번 설정합니다.



foreign_keys와 busy_timeout은 연결마다 다시 걸어야 합니다. 마이그레이션 SQL에 써 두면 그 연결에만 적용됩니다.



그래서 db.ts의 open()이 연결을 열 때마다 아래처럼 설정합니다. web과 daemon 둘 다 이 함수만 씁니다.

const db = new DatabaseSync(path, { timeout: 5000 });   // v24.0+ : busy_timeout
db.exec('PRAGMA foreign_keys = ON;');

-- 001_init.sql
PRAGMA journal_mode = WAL;     -- 파일에 남음. foreign_keys·busy_timeout은 db.ts에서 연결마다

CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 전역 설정 (키-값). 계정 한도 상태, 배치 대기 시간 등
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_by  INTEGER REFERENCES operators(id),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 사람 (대시보드 사용자)
CREATE TABLE operators (
  id            INTEGER PRIMARY KEY,
  display_name  TEXT NOT NULL,
  login         TEXT NOT NULL UNIQUE,          -- Tailscale 로그인 또는 고정 id
  token_hash    TEXT,                          -- 토큰 인증 시에만, 해시만
  role          TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','viewer')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  disabled_at   TEXT
);

-- Claude 계정 (비밀 없음)
CREATE TABLE claude_accounts (
  id                 INTEGER PRIMARY KEY,
  account_key        TEXT NOT NULL UNIQUE,     -- lower(email)|org_id 또는 api:<apiKeySource>
  display_name       TEXT NOT NULL,
  email              TEXT,
  org_id             TEXT,
  org_name           TEXT,
  org_name           TEXT,                     -- = SDK accountInfo().organization (run 대조 키)
  auth_method        TEXT,                     -- CLI authMethod: none|claude.ai|oauth_token|api_key|api_key_helper|third_party
  token_source       TEXT,                     -- SDK tokenSource (구독 로그인에서는 비어 있음)
  api_key_source     TEXT,                     -- SDK apiKeySource
  subscription_type  TEXT,                     -- CLI 값 (예: max). 참고용
  sdk_subscription_type TEXT,                  -- SDK 값 (예: Claude Max). 참고용
  plan_tier          TEXT,                     -- CLI planTier (예: max_5x)
  login_expires_at   TEXT,                     -- CLI loginExpiresAt / result.credential_expires_at
  limit_status       TEXT NOT NULL DEFAULT 'ok' CHECK (limit_status IN ('ok','limited')),
  limited_until      TEXT,                     -- rate_limit_event.resetsAt (ISO로 변환)
  rate_limit_type    TEXT,                     -- rate_limit_info.rateLimitType
  rate_limit_utilization REAL,                 -- 마지막으로 받은 utilization
  rate_limit_seen_at TEXT,
  first_seen_at      TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 공장 (데몬 안의 논리 단위)
CREATE TABLE factories (
  id                   TEXT PRIMARY KEY,       -- 'f1'
  label                TEXT NOT NULL,
  expected_account_id  INTEGER NOT NULL REFERENCES claude_accounts(id),
  status               TEXT NOT NULL DEFAULT 'idle'
                        CHECK (status IN ('idle','running','paused','limited','offline')),
  max_concurrency      INTEGER NOT NULL DEFAULT 1,
  daily_budget_usd     REAL,
  heartbeat_at         TEXT,
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE repos (
  id                  INTEGER PRIMARY KEY,
  name                TEXT NOT NULL UNIQUE,    -- 'Spodia-Inc/playv_api'
  default_branch      TEXT NOT NULL DEFAULT 'main',
  owner_factory_id    TEXT REFERENCES factories(id),  -- 레포 담당 공장 (배분 규칙 2)
  enabled             INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE goals (
  id                 INTEGER PRIMARY KEY,
  factory_id         TEXT REFERENCES factories(id),   -- 배분 전 NULL
  repo_id            INTEGER NOT NULL REFERENCES repos(id),
  title              TEXT NOT NULL,
  body               TEXT NOT NULL,
  priority           INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
                       'draft','queued','planning','plan_review','running','reviewing',
                       'fixing','waiting_human','ready_to_merge','done',
                       'paused','limited','failed','cancelled')),
  budget_usd         REAL,
  fix_rounds         INTEGER NOT NULL DEFAULT 0,
  created_by         INTEGER NOT NULL REFERENCES operators(id),
  started_by         INTEGER REFERENCES operators(id),
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  started_at         TEXT,
  finished_at        TEXT
);
CREATE INDEX goals_status ON goals(status, priority DESC, id);

-- SDK 세션 (resume 단위)
CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,               -- SDK session_id
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  task_id       INTEGER REFERENCES tasks(id),   -- 플래너는 NULL
  role          TEXT NOT NULL CHECK (role IN ('planner','implement','fix','review','verify')),
  factory_id    TEXT NOT NULL REFERENCES factories(id),
  forked_from   TEXT REFERENCES sessions(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 실행 1회 (query() 1회 = 최초 또는 resume). "누가 실행했나"의 기준
CREATE TABLE runs (
  id                 INTEGER PRIMARY KEY,
  session_id         TEXT REFERENCES sessions(id), -- 첫 메시지 전에는 NULL, 받으면 채움
  goal_id            INTEGER NOT NULL REFERENCES goals(id),
  task_id            INTEGER REFERENCES tasks(id),
  role               TEXT NOT NULL CHECK (role IN ('planner','implement','fix','review','verify')),
  factory_id         TEXT NOT NULL REFERENCES factories(id),
  claude_account_id  INTEGER REFERENCES claude_accounts(id),  -- accountInfo()로 확인 후 채움
  account_verified   INTEGER NOT NULL DEFAULT 0,
  trigger            TEXT NOT NULL CHECK (trigger IN
                       ('start','resume_restart','resume_answer','resume_block','resume_fix','retro')),
  model              TEXT,
  sdk_version        TEXT,
  cli_version        TEXT,
  result_subtype     TEXT,                      -- success / error_max_turns / error_during_execution / error_max_budget_usd ...
  result_is_error    INTEGER,                   -- 미로그인은 subtype=success, is_error=1
  terminal_reason    TEXT,                      -- completed / api_error / blocking_limit / rapid_refill_breaker ...
  api_error_status   INTEGER,
  -- 비용과 토큰은 "이 run의 몫"만 저장한다. resume run의 total_cost_usd·modelUsage는 세션 누적값이다 [M0-4]
  cost_usd           REAL,                      -- 이 run 몫 (추정치)
  cost_source        TEXT CHECK (cost_source IN ('since_last','delta','first','unknown')),
  session_cost_cum_usd REAL,                    -- result.total_cost_usd 원값 (세션 누적, 차 계산용)
  input_tokens       INTEGER,                   -- 아래 토큰은 이 run 몫, modelUsage 기준
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  thinking_tokens    INTEGER,
  model_usage        TEXT,                      -- 이 run 몫 modelUsage JSON (subagent 포함)
  permission_denials TEXT,                      -- result.permission_denials JSON
  subagent_stats     TEXT,                      -- result.subagent_stats JSON
  num_turns          INTEGER,
  started_at         TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at           TEXT,
  -- 세션 원문 (11A)
  transcript_state   TEXT NOT NULL DEFAULT 'live'
                       CHECK (transcript_state IN ('live','hot','archived','missing')),
  tool_result_files  INTEGER NOT NULL DEFAULT 0, -- CLI가 따로 저장한 큰 도구 출력 수 (11A.5)
  transcript_path    TEXT,                      -- data/transcripts/... (archived일 때)
  transcript_sha256  TEXT,
  transcript_bytes_raw  INTEGER,                -- 가린 뒤 원문 크기
  transcript_bytes_gz   INTEGER,
  message_count      INTEGER,
  redaction_count    INTEGER NOT NULL DEFAULT 0,
  archived_at        TEXT
);
CREATE INDEX runs_account ON runs(claude_account_id, started_at);
CREATE INDEX runs_goal ON runs(goal_id, started_at);

-- 세션 원문 (SDK가 내보낸 메시지 하나 = 한 행). 비밀을 가린 뒤 저장한다.
-- 보관 처리 뒤에는 body를 NULL로 만들고 메타데이터만 남긴다. 원문은 runs.transcript_path에 있다.
CREATE TABLE run_messages (
  id            INTEGER PRIMARY KEY,
  run_id        INTEGER NOT NULL REFERENCES runs(id),   -- → 계정·공장·세션
  seq           INTEGER NOT NULL,                       -- run 안 순번 (0부터)
  ts            TEXT NOT NULL DEFAULT (datetime('now')),
  type          TEXT NOT NULL,       -- system|assistant|user|tool_use|tool_result|result|rate_limit_event|tool_result_file|other
  subtype       TEXT,                -- init, thinking_tokens, permission_denied, task_started,
                                     -- background_tasks_changed, success, error_* 등
  tool_name     TEXT,
  tool_use_id   TEXT,
  is_error      INTEGER NOT NULL DEFAULT 0,
  bytes_raw     INTEGER NOT NULL,                       -- 가린 뒤 body 크기
  redactions    INTEGER NOT NULL DEFAULT 0,             -- 이 메시지에서 가린 개수
  redaction_kinds TEXT,                                 -- JSON ["github_token","env_file",...]
  preview       TEXT,                                   -- 앞 300자 (목록 표시용, 가린 뒤)
  body          TEXT,                                   -- 가린 뒤 원문 JSON. 보관 후 NULL
  UNIQUE (run_id, seq)
);
CREATE INDEX run_messages_run ON run_messages(run_id, seq);

-- 계획 (버전별. 승인 대상)
CREATE TABLE plans (
  id            INTEGER PRIMARY KEY,
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  version       INTEGER NOT NULL,
  summary       TEXT NOT NULL,
  body          TEXT NOT NULL,                  -- submit_plan 원문 JSON
  run_id        INTEGER NOT NULL REFERENCES runs(id),
  status        TEXT NOT NULL DEFAULT 'proposed'
                  CHECK (status IN ('proposed','approved','rejected','superseded')),
  decided_by    INTEGER REFERENCES operators(id),
  decided_note  TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at    TEXT,
  UNIQUE (goal_id, version)
);

CREATE TABLE tasks (
  id             INTEGER PRIMARY KEY,
  goal_id        INTEGER NOT NULL REFERENCES goals(id),
  plan_id        INTEGER NOT NULL REFERENCES plans(id),
  key            TEXT NOT NULL,                 -- 계획 안 식별자
  kind           TEXT NOT NULL CHECK (kind IN ('implement','fix','review','verify')),
  title          TEXT NOT NULL,
  contract       TEXT NOT NULL,  -- JSON {spec, acceptance, scope_in, scope_out, owned_paths[], defaults[], verify_cmd, topics[]}
  depends_on     TEXT NOT NULL DEFAULT '[]',    -- JSON task id 배열
  status         TEXT NOT NULL DEFAULT 'todo'
                   CHECK (status IN ('todo','running','blocked','done','failed','cancelled')),
  worktree_path  TEXT,
  branch         TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  started_at     TEXT,
  finished_at    TEXT,
  UNIQUE (goal_id, plan_id, key)
);
CREATE INDEX tasks_goal ON tasks(goal_id, status);

-- 이벤트 (추가만 함)
CREATE TABLE events (
  id                 INTEGER PRIMARY KEY,
  ts                 TEXT NOT NULL DEFAULT (datetime('now')),
  actor_type         TEXT NOT NULL CHECK (actor_type IN ('agent','daemon','human')),
  operator_id        INTEGER REFERENCES operators(id),        -- human
  run_id             INTEGER REFERENCES runs(id),             -- agent (도구 경유 daemon 동작 포함)
  claude_account_id  INTEGER REFERENCES claude_accounts(id),  -- run에서 복사 (필터용, 불변)
  factory_id         TEXT REFERENCES factories(id),
  goal_id            INTEGER REFERENCES goals(id),
  task_id            INTEGER REFERENCES tasks(id),
  kind               TEXT NOT NULL,  -- state|progress|tool_denied|push|pr|cost|limit|error|dispatch|account_new|account_mismatch|human_action|cleanup
  message            TEXT NOT NULL,
  data               TEXT                                     -- JSON
);
CREATE INDEX events_goal ON events(goal_id, id);
CREATE INDEX events_account ON events(claude_account_id, id);

CREATE TABLE artifacts (
  id          INTEGER PRIMARY KEY,
  goal_id     INTEGER NOT NULL REFERENCES goals(id),
  task_id     INTEGER REFERENCES tasks(id),
  run_id      INTEGER REFERENCES runs(id),
  kind        TEXT NOT NULL CHECK (kind IN ('pr','branch','commit','file','url','screenshot','review')),
  ref         TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 목표 안의 결정과 가정 (블랙보드)
CREATE TABLE decisions (
  id               INTEGER PRIMARY KEY,
  goal_id          INTEGER NOT NULL REFERENCES goals(id),
  task_id          INTEGER REFERENCES tasks(id),
  topic            TEXT NOT NULL,               -- 'api/user/response-shape'
  choice           TEXT NOT NULL,
  rationale        TEXT,
  source           TEXT NOT NULL CHECK (source IN ('plan','planner','human','assumption','rule')),
  status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','pending_review','rejected','superseded')),
  reversible       INTEGER NOT NULL DEFAULT 1,
  run_id           INTEGER REFERENCES runs(id),        -- 에이전트가 만든 경우
  operator_id      INTEGER REFERENCES operators(id),   -- 사람이 만든 경우
  rule_id          INTEGER REFERENCES rules(id),       -- 규칙이 답한 경우
  reviewed_run_id  INTEGER REFERENCES runs(id),        -- 리뷰에서 판정한 run
  review_note      TEXT,
  superseded_by    INTEGER REFERENCES decisions(id),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at      TEXT
);
CREATE INDEX decisions_goal_topic ON decisions(goal_id, topic, status);

-- 하위 세션이 막힌 지점
CREATE TABLE blocks (
  id            INTEGER PRIMARY KEY,
  task_id       INTEGER NOT NULL REFERENCES tasks(id),
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  topic         TEXT NOT NULL,
  detail        TEXT NOT NULL,
  options       TEXT,                           -- JSON
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','escalated')),
  run_id        INTEGER NOT NULL REFERENCES runs(id),          -- block을 부른 run
  resolved_by   TEXT CHECK (resolved_by IN ('rule','cache','planner','human')),
  resolved_run_id INTEGER REFERENCES runs(id),                 -- 플래너가 풀었을 때
  decision_id   INTEGER REFERENCES decisions(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at   TEXT
);
CREATE INDEX blocks_open ON blocks(goal_id, status);

-- 데몬이 결정적으로 답하는 규칙
CREATE TABLE rules (
  id             INTEGER PRIMARY KEY,
  scope          TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global','repo')),
  repo_id        INTEGER REFERENCES repos(id),
  topic_pattern  TEXT NOT NULL,                 -- glob: 'deps/*'
  answer         TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_by     INTEGER NOT NULL REFERENCES operators(id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by     INTEGER REFERENCES operators(id),
  updated_at     TEXT
);

-- 사람에게 묻거나 승인받는 것 (플래너와 데몬만 생성)
CREATE TABLE human_requests (
  id            INTEGER PRIMARY KEY,
  goal_id       INTEGER NOT NULL REFERENCES goals(id),
  kind          TEXT NOT NULL CHECK (kind IN ('question','plan_approval','merge_ready','account_mismatch')),
  prompt        TEXT NOT NULL,
  options       TEXT,                           -- JSON
  plan_id       INTEGER REFERENCES plans(id),
  block_id      INTEGER REFERENCES blocks(id),
  created_run_id INTEGER REFERENCES runs(id),   -- 플래너가 만든 경우
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','cancelled')),
  answer        TEXT,
  answered_by   INTEGER REFERENCES operators(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at   TEXT
);
CREATE INDEX human_requests_open ON human_requests(status, created_at);

-- 대시보드 → 데몬 제어 요청
CREATE TABLE controls (
  id            INTEGER PRIMARY KEY,
  factory_id    TEXT REFERENCES factories(id),
  goal_id       INTEGER REFERENCES goals(id),
  action        TEXT NOT NULL CHECK (action IN
                  ('start','pause','resume','cancel','reprioritize','reassign','retry')),
  payload       TEXT,
  requested_by  INTEGER NOT NULL REFERENCES operators(id),
  requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at    TEXT,
  result        TEXT
);
CREATE INDEX controls_pending ON controls(applied_at, id);

-- 공장 사이 공유 메모리 (교훈과 규칙 후보)
CREATE TABLE knowledge (
  id                INTEGER PRIMARY KEY,
  scope             TEXT NOT NULL CHECK (scope IN ('global','repo')),
  repo_id           INTEGER REFERENCES repos(id),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  tags              TEXT,
  status            TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','retired')),
  proposed_run_id   INTEGER REFERENCES runs(id),        -- 에이전트 제안
  proposed_by       INTEGER REFERENCES operators(id),   -- 사람 직접 작성
  source_goal_id    INTEGER REFERENCES goals(id),
  approved_by       INTEGER REFERENCES operators(id),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  approved_at       TEXT,
  retired_at        TEXT
);

-- 계정별 비용과 사용량 조회 뷰
-- runs.cost_usd·토큰은 run 몫만 담으므로 그대로 합해도 이중 계산되지 않는다 [M0-4]
CREATE VIEW v_account_usage AS
SELECT r.claude_account_id, a.display_name, r.factory_id,
       date(r.started_at) AS day, r.role,
       count(*) AS runs, sum(r.cost_usd) AS cost_usd,
       sum(CASE WHEN r.cost_source = 'unknown' THEN 1 ELSE 0 END) AS runs_cost_unknown,
       sum(r.input_tokens) AS input_tokens, sum(r.output_tokens) AS output_tokens
FROM runs r LEFT JOIN claude_accounts a ON a.id = r.claude_account_id
GROUP BY r.claude_account_id, r.factory_id, date(r.started_at), r.role;

CREATE VIEW v_goal_cost AS
SELECT goal_id, claude_account_id, sum(cost_usd) AS cost_usd, count(*) AS runs
FROM runs GROUP BY goal_id, claude_account_id;

쓰기 주체. 한 행의 상태를 바꾸는 주체는 하나로 정합니다.







테이블



web(사람)



daemon(에이전트·데몬)





goals



등록, 본문·우선순위 수정(draft일 때)



상태, factory_id, 시작·종료 시각





plans



승인·반려(decided_*)



생성





controls



생성



applied_at, result





human_requests



답변



생성, 취소





rules, operators, repos, factories(설정), settings



전부



factories.status·heartbeat_at, settings의 한도 키





knowledge



승인, 폐기, 직접 작성



제안





나머지(runs, run_messages, sessions, tasks, events, artifacts, decisions, blocks, claude_accounts)



읽기만. 단 사람 행동의 events는 web이 씁니다



전부

비용은 runs에만 저장합니다. goals와 tasks의 비용은 뷰에서 계산하므로 중복 저장하지 않습니다.

마이그레이션. app/shared/schema/migrations/NNN_name.sql을 번호 순으로 트랜잭션 안에서 적용하고 schema_migrations에 기록합니다.





적용은 web 프로세스가 시작할 때만 합니다.



데몬은 시작할 때 최신 버전과 일치하는지 확인하고, 다르면 시작을 거부합니다.



001은 위 DDL 전체입니다.



SQLite ALTER의 제약 때문에 컬럼을 바꿀 때는 새 테이블을 만들어 복사하는 방식을 씁니다.

6. 상태 머신과 배분

6.1 목표(goal)

draft ─(주인: 시작)→ queued ─(배분)→ planning ─(submit_plan)→ plan_review
plan_review ─(주인 승인)→ running ─(구현 작업 전부 done, PR 생성)→ reviewing
plan_review ─(주인 반려+의견)→ planning (플래너 resume, plan version+1)
reviewing ─(리뷰 pass)→ ready_to_merge ─(gh: merged)→ done
reviewing ─(리뷰 changes, fix_rounds<2)→ fixing → reviewing
reviewing ─(fix_rounds=2 후에도 changes)→ waiting_human
running/reviewing/fixing ─(풀리지 않는 block, escalate)→ waiting_human ─(답변)→ 이전 상태
(어느 상태든) ─(주인: pause)→ paused ─(resume)→ 이전 상태
(어느 상태든) ─(주인: cancel)→ cancelled
(실행 중) ─(계정 한도)→ limited ─(한도 풀림, 자동 재개 최대 3회)→ 이전 상태
(실행 중) ─(재시도 초과, 계정 불일치)→ failed / paused
ready_to_merge ─(gh: closed without merge)→ waiting_human
ready_to_merge ─(gh: 검사 실패·충돌)→ fixing, 상한이면 waiting_human
waiting_human ─(gh: merged)→ done





done이 되면 다음 목표로 자동으로 넘어가지 않습니다. 대기열에 있는 목표도 주인이 "시작"을 눌러야 queued가 됩니다.

6.2 작업(task)





상태 흐름: todo → running → done | failed | blocked. blocked가 풀리면 todo로 돌아갑니다.



실행 조건





depends_on이 모두 done이어야 합니다.



공장의 동시 실행 상한 안이어야 합니다.



owned_paths가 실행 중인 다른 작업과 겹치지 않아야 합니다.



attempts ≥ 2에서 실패하면 플래너 묶음 처리로 넘깁니다(9장 마스터 개입 4번).

6.3 자동 배분 (데몬 dispatcher.ts, LLM 없음)

queued이고 factory_id가 NULL인 목표를 우선순위와 id 순으로 처리합니다.





계정이 limited이면 배정하지 않습니다.



같은 레포의 목표가 이미 어떤 공장에서 planning부터 fixing 사이에 있으면 그 공장에 넣습니다(레포 잠금). 같은 공장 안에서는 순서대로 처리됩니다.



레포에 owner_factory_id가 있고 그 공장이 paused나 offline이 아니면 그 공장에 넣습니다.



그 밖에는 running·paused가 아닌 공장 중 진행 중인 목표 수가 가장 적은 공장에 넣습니다. 같으면 id가 작은 공장입니다.



넣을 곳이 없으면 그대로 둡니다.

배정은 events(kind='dispatch')에 이유와 함께 남깁니다. 주인은 controls.reassign으로 공장을 바꿀 수 있는데, queued일 때만 됩니다.

7. 세션 동작 (목표 하나의 흐름)





계획 (플래너 run)





cwd는 기준 clone입니다. 쓰기 도구는 막습니다.



systemPrompt는 {type:'preset', preset:'claude_code', append: 공장 규칙 + 승인된 knowledge + rules 요약}입니다.



플래너는 레포를 탐색한 뒤 submit_plan을 부릅니다.



데몬이 계획 계약을 검증합니다.





필수 필드가 있는지



병렬로 돌 수 있는 작업끼리 owned_paths가 겹치지 않는지



topic 키 형식이 맞는지



통과하면 plans(proposed)와 human_requests(plan_approval)를 만들고 목표를 plan_review로 둡니다. 실패하면 이유를 담아 플래너를 resume합니다(최대 2회).



승인





주인이 대시보드에서 승인하면 tasks를 확정하고, 계획에 들어 있던 결정을 decisions(source='plan')에 넣습니다.



반려하면 의견을 담아 플래너를 resume하고, version을 하나 올립니다.



실행 (작업마다 별도 run)





데몬이 worktree를 만듭니다: git -C repos/<r> fetch 다음 git worktree add worktrees/f1-g12-t3 -b factory/f1/g12-<slug> origin/<default>.



같은 목표의 구현 작업들은 브랜치 하나를 공유하고 순서대로 진행합니다. 병렬로 돌릴 때는 작업마다 하위 브랜치를 만들고, 데몬이 목표 브랜치로 rebase합니다. 병렬은 M4 이후입니다.



세션 프롬프트는 작업 계약 전체, 해당 목표의 active 결정, 다른 작업이 남긴 pending_review 가정입니다.



SDK subagents를 쓰는 범위: 세션 안에서 탐색하는 정도는 써도 됩니다. 작업 단위로는 쓰지 않고, 작업마다 별도 세션을 띄웁니다. 그래야 run별 계정·비용·resume·worktree를 분리할 수 있습니다. subagents의 병렬·중첩 동작은 확인하지 못했습니다(subagents).



완료 판정은 세션이 "끝났다"고 말하는 것으로 하지 않습니다. 데몬이 verify_cmd를 실행해 통과해야 작업이 done이 됩니다.



PR: 구현 작업이 모두 끝나면 데몬이 마지막 run에 push_branch, open_pr 호출을 지시합니다. 세션이 부르면 데몬이 실행합니다. PR 본문에는 목표, 계획 링크, 가정 목록, run별 계정과 비용 요약이 들어갑니다.



리뷰 (새 run, 읽기 전용): 리뷰 세션에 PR diff, 작업 계약, pending_review 가정을 줍니다. 리뷰 세션은 submit_review를 부릅니다.





pass이고 가정이 모두 accepted이면 ready_to_merge로 둡니다.



changes이거나 rejected 가정이 있으면 fix 작업을 만듭니다(구현 세션을 resume). 그 뒤 다시 리뷰하며, 최대 2회입니다.



검증 (UI 목표에만): verify run이 앱을 띄우고 스크린샷을 attach_artifact로 남깁니다. 끝나면 데몬이 프로세스를 정리합니다.



merge 대기





데몬이 human_requests(merge_ready)를 만듭니다. 내용은 PR 링크, 리뷰 요약, 가정 판정입니다.



주인은 GitHub에서 직접 merge합니다.



데몬은 5분마다 gh pr view <url> --json state,mergedAt을 확인하다가, merged가 되면 done, 닫혔으면 waiting_human으로 둡니다.



종료 (done이나 cancelled가 되면)





플래너를 resume해 회고합니다(propose_knowledge, 0~3건).



CLI가 따로 저장한 큰 도구 출력을 가린 뒤 원문에 합칩니다(11A.5).



남은 프로세스를 정리합니다(16장). 그다음 worktree를 지웁니다. 브랜치는 merge 뒤 GitHub 설정에 따라 지웁니다.



CLI 쪽 원문을 지웁니다 [M0-10]: 이 목표의 세션들이 남긴 ~/.claude/projects/<cwd 인코딩>/(세션 JSONL과 tool-results/)와 /private/tmp/claude-<uid>/<cwd 인코딩>/(백그라운드 출력). resume에 JSONL이 필요하므로 이 시점 전에는 지우지 않습니다. 지운 것은 events(kind='cleanup')에 남깁니다.

재시작 뒤 resume





데몬이 뜨면 running 상태인 작업과 계획 중인 목표를 찾습니다.



마지막 run의 session_id로 resume하는 새 run(trigger='resume_restart')을 만듭니다. 프롬프트는 "데몬 재시작으로 중단됨. git status와 계약을 확인하고 이어서 진행"입니다.



같은 작업에서 3번을 넘으면 failed로 두고 플래너 묶음 처리로 넘깁니다.

막힌 작업 묶음 처리





하위 세션이 block을 부르면 데몬이 먼저 rules를 찾고, 그다음 같은 topic의 active 결정을 찾습니다. 찾으면 결정을 기록하고 바로 resume합니다(resolved_by=rule|cache).



남은 것은 다음 중 먼저 오는 때에 플래너 run(trigger='resume_block') 한 번으로 모아 넘깁니다.





실행할 수 있는 작업이 0개가 됐을 때



가장 오래된 open block이 10분을 넘었을 때(settings.block_batch_minutes=10)



리뷰가 끝났을 때

한도와 비용 (M0 반영 [M0-4·5·6])





한도 신호: 모든 run이 시작될 때 rate_limit_event가 옵니다. 내용은 rate_limit_info.status, resetsAt(유닉스 초), rateLimitType, utilization입니다. 정상일 때 status는 allowed입니다. 한도로 보는 신호는 아래 셋 중 하나입니다.





rate_limit_event.rate_limit_info.status === 'rejected'



assistant 메시지 error: 'rate_limit'



result terminal_reason이 'blocking_limit' 또는 'rapid_refill_breaker'



사용자에게 보이는 문구는 You've hit your session limit · resets …입니다. api_error_status=429나 "Request rejected (429)"는 문서상 API 키와 클라우드 제공자용이라 구독에서는 기준으로 쓰지 않습니다.



처리





claude_accounts에 limit_status='limited', limited_until=resetsAt, rate_limit_type을 기록합니다. 그 계정을 쓰는 모든 공장의 run을 abortController로 중단하고, 목표를 limited로 둡니다.



resetsAt이 지난 뒤 프로브 run(짧은 질의) 한 번으로 풀렸는지 확인합니다. resetsAt이 없으면 30분 뒤에 확인합니다. 자동 재개는 최대 3회이고, 그 뒤에는 waiting_human으로 둡니다.



다른 계정으로 넘기지 않습니다.



allowed일 때 오는 utilization도 매번 claude_accounts.rate_limit_utilization에 저장해 개요에 표시합니다. 80%가 넘으면 주의 신호를 띄웁니다.



비용은 이 run 몫만 저장합니다. resume한 run의 total_cost_usd와 modelUsage는 세션 누적값입니다(M0 실측: 이전 0.001053 = 누적 $0.007797). 그대로 넣고 합하면 이중 계산이 됩니다. 이 run 몫은 아래 순서로 정합니다.





result에 model_usage_since_last_result가 있으면 그 costUSD와 토큰의 합을 씁니다(cost_source='since_last'). 실측으로 확인한 필드지만 타입 정의에는 없어서, 없을 때를 대비해 2번을 둡니다.



없으면 같은 세션의 직전 run에 기록한 session_cost_cum_usd와의 차를 씁니다('delta'). 첫 run이면 그대로 씁니다('first').



중단돼서 result가 없는 run은 cost_source='unknown', cost_usd=NULL로 둡니다. 이 몫은 다음 resume run의 차(delta)에 함께 잡힐 수 있다는 점을 화면에 표시합니다.





토큰 컬럼은 usage(메인 루프만)가 아니라 modelUsage(이 run 몫)에서 채웁니다.



구독 로그인에서는 이 금액이 실제 청구액이 아니라 사용량 지표입니다.



오류 결과 처리: 오류 result(error_max_budget_usd, 미로그인 등)가 나온 뒤 for await가 예외를 던집니다. 어댑터는 result를 먼저 저장하고, 그다음 이 예외를 잡아 run을 정상적으로 닫습니다. 미로그인은 subtype:'success', is_error:true, terminal_reason:'api_error'로 오므로 is_error로 판정합니다.



작업 예산(maxBudgetUsd)은 한 턴만큼 넘을 수 있습니다. API 호출이 끝난 뒤에 검사하기 때문에, 넘은 그 턴의 도구도 이미 실행됩니다(M0: 상한 0.00105, ls 실행됨). 그래서 작업 예산은 여유 있게 잡습니다.



하루 예산: SDK에 맡기지 않습니다. 데몬이 runs.cost_usd를 직접 합산해서, 공장의 daily_budget_usd를 넘으면 새 run을 시작하지 않습니다.

8. 에이전트 도구 (SDK 내장 MCP 서버 factory)

모든 도구 호출은 events(kind='tool', run_id)에 남깁니다. 데몬이 도구 핸들러에 run_id를 넘겨 주기 때문에, 어느 run(계정, 공장, 세션)이 불렀는지 남습니다.







도구



입력



출력



역할





submit_plan



{summary, decisions:[{topic,choice,rationale}], tasks:[{key,kind,title,depends_on[],contract:{spec,acceptance,scope_in,scope_out,owned_paths[],defaults[],verify_cmd,topics[]}}]}



{plan_id, errors[]}



planner





resolve_blocks



[{block_id, topic, choice, rationale}]



{resolved[]}



planner





escalate_to_human



{question, options?[], block_id?}



{request_id}(이후 세션 종료)



planner





propose_knowledge



{scope, repo?, title, body, tags?}



{id}



planner(회고)





lookup_decisions



{topic?}



[{topic, choice, source, status}]



전부





record_assumption



{topic, choice, reason, reversible, impact}



{decision_id}



implement, fix, verify





block



{topic, detail, options?[]}



"작업 정지됨. 지금 종료하라"



implement, fix, verify





report_progress



{message, percent?}



ok



전부





attach_artifact



{kind, ref, note?}



{id}



전부





push_branch



{}



{branch, sha}



implement, fix





open_pr



{title, body}



{url}



implement





submit_review



{verdict:'pass'|'changes', findings:[{file,line,severity,summary}], assumptions:[{decision_id, verdict:'accepted'|'rejected', reason}]}



ok



review





하위 세션에는 ask_human도 ask_master도 없습니다. 사람에게 묻는 것은 플래너의 escalate_to_human뿐입니다.



block으로 가는 경우는 아래뿐입니다. 그 밖에 되돌릴 수 있는 일은 모두 record_assumption으로 처리합니다.





scope_out이나 owned_paths를 벗어나야 할 때



공개 API, DB 스키마, 데이터 삭제나 마이그레이션



보안이나 권한



새 의존성



acceptance끼리 서로 모순될 때



push_branch는 브랜치가 factory/<공장>/g<목표>-로 시작하지 않으면 거부합니다.



open_pr의 base는 repos.default_branch로 고정합니다. PR은 목표당 하나만 만듭니다.

9. 질문 줄이기 정책





작업 계약. acceptance, scope_in·scope_out, owned_paths, defaults, verify_cmd, topics가 비어 있으면 데몬이 계획을 거부합니다.



결정 로그. 세션을 시작할 때 해당 목표의 active 결정을 프롬프트에 넣습니다. 진행 중에는 lookup_decisions로 조회합니다. 같은 topic은 한 번 답하면 다시 묻지 않습니다(캐시).



가정하고 진행. record_assumption으로 pending_review 상태의 결정을 남깁니다. 다른 작업 세션에도 이 가정이 보입니다.



리뷰에서 가정 판정. rejected가 나오면 fix 작업이 생기고, 그 결정은 rejected로 남습니다.



막힘 처리 순서. 규칙, 캐시, 플래너 묶음 처리(10분), 사람 순입니다. 막힌 작업만 멈추고, 의존 관계가 없는 작업은 계속 돕니다.



초기 rules(주인 결정: 권장안)







topic_pattern



answer





deps/*



새 의존성 추가 금지. 기존 의존성과 표준 라이브러리로 해결한다





tooling/formatter*, tooling/lint*



포맷터·린트 설정 변경 금지





db/migration*



마이그레이션 생성 금지. 필요하면 block 대신 escalate 대상으로 표시한다

db/migration은 규칙 답이 "금지 + 사람 확인"이므로 데몬이 바로 escalated로 둡니다.

마스터(플래너)가 꼭 개입하는 경우





처음 계획을 세울 때와 반려 후 다시 세울 때



규칙과 캐시로 풀리지 않은 block을 묶어서 처리할 때



리뷰에서 rejected된 가정이 다른 작업에도 영향을 줄 때



같은 작업이 두 번 넘게 실패해 다시 나눠야 할 때



목표 종료 회고



사람에게 올릴지 판단할 때

10. 권한, 격리, 브랜치





SDK 옵션 (M0 반영 [M0-7])





settingSources: ['project']: 레포의 CLAUDE.md와 .claude/settings.json만 읽습니다. 사용자 수준의 ~/.claude/CLAUDE.md, 플러그인, 훅은 들어오지 않습니다(M0 실측 memoryFiles: []).



strictMcpConfig: true: settingSources만으로는 claude.ai 계정 커넥터 MCP(Claude Docs, Notion, Google Drive 등)가 그대로 붙습니다. 이 옵션을 켜서 mcpServers로 넘긴 factory 서버만 쓰게 합니다. 같은 효과를 위해 env ENABLE_CLAUDEAI_MCP_SERVERS=false도 함께 넣습니다. M0에서 둘 다 커넥터 0개를 확인했습니다.



tools로 보이는 도구 자체를 역할별로 줄입니다. 기본으로는 내장 도구 31개(CronCreate, SendToProject, Workflow, RemoteTrigger 등)가 보입니다. allowedTools는 "자동 허용"만 정할 뿐 보이는 도구를 줄이지 않습니다.





planner: Read, Glob, Grep, Bash



implement·fix·verify: Read, Glob, Grep, Edit, Write, Bash



review: Read, Glob, Grep, Bash



모든 역할에 factory MCP 도구를 더합니다.



permissionMode: 'default'. bypassPermissions는 쓰지 않습니다. 공식 문서가 격리된 컨테이너나 VM에서만 쓰라고 하고, prompt injection을 막아 주지 않는다고 밝힙니다(permission-modes).



역할별 allowedTools





planner: Read, Glob, Grep, Bash(git log:*), Bash(git show:*), Bash(ls:*), factory의 플래너 도구



implement·fix: Read, Glob, Grep, Edit, Write, Bash(git status|diff|add|commit|log|show:*), 레포의 빌드·테스트 명령(Bash(pnpm:*) 등. 레포별 repos 설정), factory의 하위 세션 도구



review: Read, Glob, Grep, Bash(git diff|log|show:*), submit_review, lookup_decisions



verify: implement 권한 + 앱 실행 명령



disallowedTools(공통): Bash(git push:*), Bash(gh:*), Bash(git checkout main:*), Bash(git reset --hard:*), Bash(sudo:*), Bash(rm -rf /:*), Bash(curl:*), Bash(wget:*), WebFetch, WebSearch. deny 규칙은 어느 모드에서나 적용됩니다(같은 문서).



비밀 파일은 읽지 못하게 막습니다. 세션 원문에 비밀이 섞이지 않게 하는 첫 방어선입니다(11A.2).





막는 규칙: Read(**/.env*), Read(**/*.pem), Read(**/*.key), Read(**/id_rsa*), Read(**/credentials*), Read(**/.credentials.json), Read(**/secrets/**), Read(/Users/Shared/factory/**), Bash(printenv:*), Bash(env:*)



M0 확인 [M0-9]: glob deny는 레포 루트와 하위 폴더 모두에서 맞았습니다. 읽기 전용 Bash(cat, head, tail, grep, sed)도 같은 Read 규칙으로 막혔습니다. 그래서 전에 넣었던 Bash(cat:*.env*)는 중복이라 뺐습니다.



남는 위험: 허용된 실행 명령(pnpm, 프로젝트 스크립트)이 내부에서 비밀 파일을 읽는 경로는 이 규칙으로 막지 못합니다(17장 10번). /Users/Shared/factory/**(DB 포함)를 막는 규칙도 같은 한계가 있습니다.



거부 기록 [M0-8]: canUseTool은 규칙에 걸리지 않은 호출에서만, 도구 실행 직전에 불립니다. 다음 경우에는 불리지 않습니다.





이름만 넣은 allowedTools(예: Read)



자동 허용되는 읽기 전용 Bash(cat, tail, ls 등)



deny 규칙에 걸린 호출



그래서 events(kind='tool_denied')는 세 군데에서 모읍니다: ① canUseTool에서 거부한 것, ② system/permission_denied 메시지, ③ result의 permission_denials(Read deny는 ②가 오지 않고 tool_result 오류와 ③에만 남습니다). runs.permission_denials에도 원값을 저장합니다.



canUseTool 자체는 목록 밖 요청을 전부 거부하고, 사람에게 묻지 않습니다.



SDK env: 상속 환경을 대체하므로 필요한 것만 명시해서 넘깁니다. 비밀 변수는 넘기지 않습니다(SDK TS 레퍼런스).





넘기는 것: PATH, HOME, LANG, USER(필수, os.userInfo().username) [M0-1], ENABLE_CLAUDEAI_MCP_SERVERS=false



3.3이 C로 정해지면 CLAUDE_CODE_OAUTH_TOKEN을 더합니다.



격리





작업마다 worktree를 따로 둡니다(같은 목표는 브랜치 하나).



데몬은 세션의 cwd를 worktree로 고정합니다. 리뷰 세션도 같은 worktree에서 읽기만 합니다.



GitHub





factory 사용자의 gh 토큰은 fine-grained로, 담당 레포에 Contents RW와 Pull requests RW만 줍니다. merge는 브랜치 보호(main과 배포 브랜치에 리뷰 필수, 직접 push 금지)로 막습니다.



push와 PR은 데몬만 실행하고, 세션은 gh를 쓸 수 없습니다.

11. 대시보드

11.0 MVP 범위 (M2 3일 고정)

고도화 후보(plans/ai-factory-dashboard-upgrades.md) 중 3일 안에 들어가는 것만 MVP에 넣었습니다. 일정을 맞추려고 기존 M2 범위에서도 일부(활동 기록 화면, 계정 사용량 화면)를 다음 단계로 옮겼습니다. 두 화면의 데이터는 MVP에서도 쌓이고, 목표 상세와 run 화면에서는 볼 수 있습니다.







순서



기능



MVP



이유





1



통합 개입함(A1): 계획 승인, 질문, 사람에게 올라온 막힘, merge 준비, 계정 불일치를 한 목록에. 종류별 탭과 처리 버튼



✅ 넣음



가장 우선. 주인의 대기 시간이 곧 공장 처리량입니다





2



주의 신호: 개입함 배지, 탭 제목의 개수, 파비콘 점, 오래된 요청 강조(11.3)



✅ 넣음



기본 알림 수단입니다. 웹 푸시는 2026-12-23에 추가했습니다. 반나절이면 됩니다





3



계획 검토 화면(C1, 기본형): 요약, 결정, 작업 트리, 작업별 계약, 검증 결과 표시(C2)



✅ 넣음



계획 승인 게이트에 필수입니다. 검증 결과는 데몬이 이미 계산합니다





4



run 원문 화면(B3): run 하나의 메시지 전체, 실행 중에는 실시간



✅ 넣음



주인이 결정했습니다(원문 저장). 11A의 저장 구조를 그대로 읽습니다





5



목표 상세 진행 탭: 작업, 실시간 이벤트 로그, 막힘·가정 패널(B2, B5)



✅ 넣음



기존 M2 범위 + 패널은 조회만 합니다





6



목표 목록과 등록(필터: 상태, 공장, 레포, 계정)



✅ 넣음



기존 범위





7



개요(공장, 계정, 처리할 일 개수)



✅ 넣음(카드 3개)



기존 범위를 줄였습니다





—



칸반 보기(B1)



➡ 다음 단계



목록 + 상태 필터로 대신합니다





—



PR·CI 상태 카드, merge 준비 배지(D1, D2)



➡ 다음 단계



MVP에서는 merge 준비 요청에 PR 링크와 리뷰 결과를 실어 보냅니다. CI는 GitHub에서 봅니다(2026-12-23 변경: 데몬이 PR 검사를 확인하고, 실패나 충돌을 고친 뒤 통과했을 때 merge를 요청합니다)





—



diff 미리보기(B4)



➡ 다음 단계



run 원문에 Edit 도구의 입력이 남으므로 변경 내용은 MVP에서도 볼 수 있습니다





—



부분 수정 후 승인(C3), 가정 판정 덮어쓰기(A2), 묶음 처리(A4)



➡ 다음 단계



MVP에서는 반려 후 다시 계획으로 충분합니다





—



계정 사용량 화면, 한도 이력, 속도 조절(E1, E2, E4)



➡ 다음 단계



데이터(runs, events)는 MVP부터 쌓입니다. 상한은 설정 화면에서 바꿉니다





—



활동 기록 통합 타임라인(H1)



➡ 다음 단계



목표 상세에 그 목표의 행위자 기록이 있습니다





—



호스트 상태 카드, 운영 버튼, 만료·버전 경고(I1, I2, I3)



➡ 다음 단계



하트비트와 로그인 만료 경고만 개요 카드에 넣습니다





—



목표 템플릿, 첨부(F1, F2)



➡ 다음 단계









—



규칙과 knowledge 화면(G1, G2)



➡ 다음 단계(M4)



knowledge 제안은 MVP 개입함에 함께 뜹니다. rules는 MVP에서 초기 세트로 고정하고, 설정 화면에서 켜고 끄기만 합니다





—



원문 검색



➡ 나중



주인이 결정했습니다





—



반응형(모바일)



➡ 다음 단계



개입함만 최소 CSS를 MVP에 넣습니다(한 열 배치)





✕



외부 알림(Slack, ntfy, 메일). 웹 푸시는 2026-12-23에 추가



넣지 않음



주인이 결정했습니다

11.1 화면

MVP 화면은 14번, 8번입니다(8번은 레포, 공장, 운영자, rules on/off만). 57번은 다음 단계입니다.





개요: 처리할 일 개수(가장 위), 공장별 상태·하트비트·동시 실행 수와 상한·오늘 비용, 계정 상태(한도, 로그인 만료)



목표 목록과 등록





필터: 상태, 공장, 레포, Claude 계정, 등록자, 기간



등록 폼: 제목, 본문, 레포, 우선순위, 예산. 공장은 자동 배분되고, 등록할 때 수동으로 지정할 수도 있습니다



버튼: 시작, 일시정지, 재개, 취소, 우선순위 변경, 재배정



목표 상세





계획 버전과 승인 이력(누가, 언제)



작업 트리(상태, 시도 횟수)



run 타임라인: run마다 역할, 계정, 공장, 세션 id, trigger, 결과, 비용, 토큰. 누르면 run 원문 화면(3a)으로 갑니다



결정과 가정(출처, 판정), 막힌 작업, 산출물(PR, 리뷰, 스크린샷)



실시간 이벤트 로그
3a. run 원문 화면(/runs/:id, 11A.4)



개입함(/inbox): 계획 승인·반려(의견 입력), 질문 답변, 사람에게 올라온 막힘, merge 준비(PR 링크와 리뷰 결과), 계정 불일치 경고, knowledge 제안.





종류별 탭과 개수를 보여 주고, 오래된 순으로 정렬합니다.



처리할 때마다 처리한 사람을 기록합니다.



계획 승인은 계획 검토 화면(/plans/:id)으로 넘어가서 합니다.



계정: claude_accounts 목록(표시명, 방식, 구독 유형, 만료, 한도 상태). 계정마다 run 수와 비용 추이(일별, 공장별, 역할별), 그 계정이 실행한 목표와 이벤트 목록



활동 기록: 모든 이벤트를 행위자(사람, 데몬, 에이전트) · 계정 · 공장 · 목표로 걸러 봅니다.



규칙과 공유 메모리: rules 편집(누가 바꿨는지 기록), knowledge 제안의 승인·폐기·수정



설정: 레포와 담당 공장, 공장 상한·예산·기대 계정, 운영자

11.2 API (JSON)

모든 쓰기 요청은 인증된 operator_id를 기록하고, 같은 내용을 events(actor_type='human')에도 한 줄 남깁니다.





GET /api/overview



GET /api/factories, PATCH /api/factories/:id, POST /api/factories/:id/controls {action}



GET /api/goals?status=&factory=&repo=&account=&operator=&from=&to=, POST /api/goals, GET /api/goals/:id, PATCH /api/goals/:id, POST /api/goals/:id/controls {action, payload}



GET /api/goals/:id/runs, GET /api/goals/:id/decisions, GET /api/goals/:id/events?after=



GET /api/requests?status=open, POST /api/requests/:id/answer {answer}, POST /api/plans/:id/approve, POST /api/plans/:id/reject {note}



GET /api/accounts, GET /api/accounts/:id/usage?from=&to=&group=day|factory|role, GET /api/accounts/:id/runs?from=&to=



GET /api/events?actor_type=&operator=&account=&factory=&goal=&kind=&after=&limit=



GET|POST|PATCH /api/rules, GET|POST /api/knowledge, POST /api/knowledge/:id/approve|retire



GET|POST|PATCH /api/repos, GET|POST /api/operators



GET /api/stream?after=<eventId>: SSE. 서버가 1초마다 events에서 id > after인 행을 읽어 id:를 붙여 보냅니다. 재연결할 때는 Last-Event-ID로 이어 받습니다. 화면은 이벤트를 받으면 해당 목록을 다시 불러옵니다. 주의 신호용으로 event: attention(개수 묶음)도 같은 스트림으로 보냅니다.



GET /api/attention: {total, plan_approval, question, block, merge_ready, warning, knowledge, oldest_open_at}. human_requests(open)와 knowledge(proposed)를 집계합니다.



GET /api/inbox?kind=&limit=: 개입함 목록(human_requests와 knowledge 제안을 합침)



GET /api/runs/:id: run 메타데이터(계정, 공장, 세션, 비용, 원문 상태)



GET /api/runs/:id/messages?after=<seq>&limit=200: 원문 메시지를 페이지 단위로 돌려줍니다. hot이면 DB에서, archived이면 gz 파일을 스트림으로 풀어 읽습니다.



GET /api/runs/:id/stream?after=<seq>: 실행 중인 run의 새 메시지(SSE)



GET /api/runs/:id/transcript.jsonl.gz: 원본 내려받기. owner만 할 수 있고, 내려받은 사실을 events에 남깁니다.

11.2a 주의 신호

의존성 없이 바닐라 JS로 만듭니다. 값은 event: attention SSE와 GET /api/attention에서 받습니다.





상단 네비게이션: 개입함 (N) 배지를 둡니다. 0이면 숨기고, 1 이상이면 강조색으로 바꿉니다. 탭마다 종류별 개수도 표시합니다.



탭 제목: document.title = "(N) AI factory". 브라우저 탭만 보고도 처리할 일이 있는지 알 수 있습니다.



파비콘 점: <canvas>로 기본 아이콘에 점을 그려 link[rel=icon]을 바꿉니다. 승인 대기가 있으면 빨간 점을 그립니다.



오래된 요청 강조: 30분 넘게 열려 있는 요청은 주황, 2시간이 넘으면 빨강으로 표시합니다. 기준 시간은 settings에 둡니다. 개요의 첫 카드에 "가장 오래 기다린 요청 N분"을 보여 줍니다.



새 항목 표시: 탭이 백그라운드였다가 돌아왔을 때(visibilitychange) 그 사이에 생긴 항목을 3초간 하이라이트합니다.



OS 알림은 웹 푸시를 켠 기기에만 보냅니다(2026-12-23 주인 결정으로 추가).

11.3 인증과 외부 접근





서버는 127.0.0.1에만 바인딩하고, tailscale serve로 tailnet 안에만 노출합니다. 공개 포트는 열지 않습니다.



운영자 식별 [M0-14]





tailscale serve는 Tailscale-User-Login, -Name, -Profile-Pic 헤더를 붙이고, 요청에 원래 들어 있던 같은 이름의 헤더는 지웁니다(문서 확인. 실제 값 형식은 아이맥에서 확인). 이 헤더는 화면에 누가 접속했는지 표시하는 데만 씁니다.



서버가 127.0.0.1로 직접 받는 요청은 이 헤더를 위조할 수 있습니다. 같은 아이맥에서 에이전트 세션의 프로세스가 돌고 있으므로 실제로 가능한 위협입니다.



그래서 **쓰기 API는 운영자 토큰 쿠키(해시만 저장) + CSRF 토큰 + SameSite=Strict**로만 허용합니다. operator_id는 쿠키에서 정합니다.

11A. 세션 원문 저장 (run_messages)

11A.1 무엇을 어떻게 저장하나





저장 대상: SDK query()가 내보내는 메시지를 모두 저장합니다. 부분 스트림(stream_event)만 저장하지 않습니다. 완성된 메시지와 내용이 겹치기 때문입니다. M0에서 실제로 나온 종류는 아래와 같습니다 [M0-10].





system/init, rate_limit_event



system/thinking_tokens



assistant: 콘텐츠 블록마다 메시지 하나(thinking 하나, tool_use 하나가 각각 따로 옴)



user(tool_result), system/permission_denied



system/task_started, system/background_tasks_changed



result



원문 전체라도 범위가 다릅니다. 큰 Bash 출력은 SDK 메시지에 잘린 상태로 들어옵니다. 모델에게는 2KB 미리보기가 가고, 인라인 한도는 기본 30,000자입니다(bashOutputMaxChars로 4,000~128,000 조절). 원본은 CLI가 따로 파일로 저장하므로, 이 파일을 가린 뒤 원문에 합칩니다(11A.5).



흐름: 데몬이 메시지를 받으면 바로 redact()(11A.2)로 가린 뒤 run_messages에 한 행씩 넣습니다. 이때 run의 transcript_state는 live입니다.



run이 끝나면 hot으로 바꿉니다. 목표가 끝나거나 run이 끝나고 24시간이 지나면 보관 처리(11A.3)를 해서 archived로 바꿉니다.



계정 추적: run_messages.run_id → runs에서 계정(claude_account_id), 공장, 세션(session_id), 역할을 알 수 있습니다. 보관 파일의 첫 줄(헤더)에도 같은 정보를 넣습니다. 그래서 파일만 따로 떨어져 있어도 누가 실행했는지 알 수 있습니다.

{"kind":"header","run_id":43,"session_id":"…","goal_id":12,"task_id":31,"role":"implement",
 "factory_id":"f1","claude_account_key":"<email|org>","sdk_version":"…","cli_version":"…",
 "started_at":"…","redaction_rules_version":3}

11A.2 비밀값 가리기 (저장 전, 데몬의 redact.ts 한 곳)

가리는 일은 세 겹으로 합니다. 앞 단계일수록 확실한 방어입니다.





읽지 못하게 막습니다(10장). .env*, 키 파일, 자격증명 파일, printenv·env를 deny로 막습니다. 원문에 들어갈 기회 자체를 없앱니다.



이미 알고 있는 비밀 값을 그대로 찾아 바꿉니다. 데몬이 시작할 때 아래 값을 모아 둡니다.





대상: 데몬 프로세스 환경변수 중 이름에 TOKEN|KEY|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|DATABASE_URL|DSN이 들어간 값, gh auth token 값, 각 레포 worktree의 .env* 값



8자 이상인 값만 메모리에 둡니다(디스크에는 쓰지 않습니다).



메시지 본문에서 같은 문자열을 찾으면 «REDACTED:env:NAME»으로 바꿉니다.



모양으로 찾아 바꿉니다(정규식). 규칙 묶음에 버전을 붙여 runs에 기록합니다.





Authorization:\s*(Bearer|Basic|token)\s+\S+, 쿠키와 Set-Cookie 값



Anthropic sk-ant-[A-Za-z0-9_-]{20,}



GitHub gh[pousr]_[A-Za-z0-9]{30,}, github_pat_[A-Za-z0-9_]{50,}



AWS AKIA[0-9A-Z]{16}, aws_secret_access_key\s*[=:]\s*\S+



Slack xox[abposr]-[A-Za-z0-9-]+



JWT eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+



-----BEGIN [A-Z ]*PRIVATE KEY----- 블록 전체



URL 안의 계정 정보 ://[^/\s:@]+:[^@\s]+@



(?i)\b(password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"']{6,}



.env 형식 줄(^[A-Z0-9_]{3,}=.+$)이 tool_result에 5줄 이상 연달아 나오면 그 블록 전체



결과 기록: 메시지마다 redactions, redaction_kinds에, run 전체 합계는 runs.redaction_count에 남깁니다. 가린 개수가 1 이상인 run은 원문 화면에 배지로 표시합니다.



한계: 모양이 일정하지 않은 비밀(임의 문자열 비밀번호 등)은 놓칠 수 있습니다. 1번 차단이 주 방어이고 2·3번은 보조입니다. 원문은 tailnet 안의 대시보드에서만 볼 수 있습니다.



테스트: test/redact.fixtures/에 비밀 종류별 샘플과 가리지 말아야 할 샘플(해시, UUID, 일반 코드)을 둡니다. 둘 다 통과해야 배포합니다.

11A.3 용량, 보관, 디스크 상한

용량 추정 (M0 실측으로 일부 보정했습니다. 구현 run 분포는 M3에서 다시 잽니다.)





M0 실측: 짧은 run(도구 13회)에서 메시지 40개, 합계 75.6KB, 평균 1.9KB였습니다. 가장 큰 메시지는 33.5KB(잘린 3MB Bash 출력)였습니다. tool_result 행은 커도 약 30KB 수준입니다.



아래 표는 그 하한 근처의 값입니다.







항목



가정



값





run당 메시지 수



구현 run 50200개, 리뷰·플래너 2080개









메시지당 크기



tool_result(파일 읽기, 테스트 출력)가 대부분



평균 2~8KB (M0 짧은 run 1.9KB)





run당 원문(가린 뒤)







약 0.2~1.5MB





목표당 run



플래너 23, 구현 24, 리뷰 1~3, 회고 1



약 6~10개





목표당 원문







약 2~12MB





압축률(JSONL, gzip)



텍스트와 코드



5~8배





목표당 압축 후







약 0.3~2MB





월 처리량 가정



하루 35개, 월 100150개









월 증가량







압축 전 0.21.8GB, 압축 후 30300MB

보관 처리: 데몬의 archive.ts가 합니다. 앞의 보관 조건이 되면 아래 순서로 처리합니다.





run_messages의 body를 seq 순서대로 꺼내, 헤더 줄 다음에 JSONL로 이어 씁니다.



Node 내장 node:zlib의 gzip 스트림으로 data/transcripts/YYYY/MM/run-<id>.jsonl.gz를 만듭니다. 새 의존성은 없습니다.



파일의 sha256과 크기를 runs에 기록합니다.



그 run의 run_messages.body를 NULL로 바꾸고 transcript_state='archived'로 둡니다. 3·4번은 한 트랜잭션입니다. 메타데이터 행(seq, type, tool_name, preview, bytes)은 남겨 목록과 필터에 씁니다.



보관 파일은 쓴 뒤 바꾸지 않습니다. 권한은 0440입니다.

이렇게 하는 이유





DB를 작게 유지해 백업(VACUUM INTO)과 쿼리를 빠르게 합니다.



원문은 바뀌지 않는 파일이라 증분 백업에 적합합니다.

디스크 상한과 보관 기간





settings.transcript_quota_gb(기본 20GB)로 상한을 둡니다. 월 300MB라면 5년 넘게 버티는 크기입니다.



80%를 넘으면 개요와 운영 카드에 주의 신호를 띄웁니다.



95%를 넘으면 새 run을 시작하지 않습니다. 이미 진행 중인 run은 마칩니다.



자동으로 지우지 않습니다. 주인이 원문 전체 저장을 정했으므로, 지우는 것은 주인이 대시보드에서 기간을 정해 실행할 때만 합니다(다음 단계, controls.action='purge_transcripts', events에 기록). 지워도 메타데이터와 계정 기록은 남기고 transcript_state='missing'으로 둡니다.



실행 중이거나 막 끝난 run의 body(live, hot)가 DB를 키우는 것은 일시적입니다. 동시 실행 2개 기준으로 수십 MB 수준입니다.

백업에 미치는 영향





DB 일일 백업: 보관 처리를 마친 원문은 DB 밖에 있으므로 백업 크기에는 hot 원문 정도만 더해집니다. 수십 MB 이하입니다.



원문 백업: data/transcripts/를 매일 rsync -a(증분)로 백업 디스크나 NAS에 복사합니다. 파일이 바뀌지 않으므로 매일 그날 새로 생긴 파일만 복사됩니다. 약 1~10MB입니다.



복구 확인: 복구한 뒤 runs.transcript_sha256와 파일 해시를 비교하는 점검 명령을 둡니다.

11A.4 원문 보기 화면 (/runs/:id, MVP)

┌──────────────────────────────────────────────────────────────────────────────┐
│ ← #12 회원 탈퇴 시 결제수단 삭제 / t2 implement / run 43                          │
│ 계정 hk(org …) · 공장 f1 · 세션 7c1e… · trigger start · 원문 archived(1.2MB→190KB) │
│ 결과 success · $0.18 · in 48k / out 6k · 메시지 112 · 🔒 가림 2                  │
├──────────────────────────────────────────────────────────────────────────────┤
│ [전체] [assistant] [tool_use] [tool_result] [오류만]     [원본 내려받기 .jsonl.gz] │
├──────────────────────────────────────────────────────────────────────────────┤
│ #0  system/init  model … · tools 14 · cwd …/worktrees/f1-g12-t2                │
│ #1  assistant    "계약을 확인했다. withdraw.service.ts부터 본다…"               │
│ #2  tool_use     Read  src/module/user/withdraw.service.ts                     │
│ #3  tool_result  (8.4KB) ▸ 펼치기                                              │
│ …                                                                              │
│ #57 tool_use     Edit  withdraw.service.ts  ▸ old/new 보기                      │
│ #80 tool_result  Bash pnpm test:unit -- withdraw  ✗ 오류 ▸ 펼치기               │
│ #81 assistant    "테스트 실패: … 가정 기록 후 수정"                               │
│ #82 tool_use     mcp__factory__record_assumption {topic: …}                    │
│ #95 tool_result  … «REDACTED:github_token» …   ← 가린 곳은 강조 표시              │
│ #111 result      success · 12 turns                                            │
├──────────────────────────────────────────────────────────────────────────────┤
│ 실행 중이면 아래로 실시간 추가(SSE) · [맨 아래 따라가기 ✓]                         │
└──────────────────────────────────────────────────────────────────────────────┘





처음에는 목록(type, tool_name, preview)만 받습니다. 펼칠 때 해당 seq의 본문을 받습니다(messages?after=&limit=).



10KB가 넘는 본문은 처음에는 접어 두고 앞 2KB만 보여 줍니다.



검색은 나중 단계입니다(주인 결정). 화면 안의 브라우저 찾기(Ctrl+F)는 펼친 내용에만 됩니다.



진입 경로: 목표 상세의 run 타임라인, 개입함의 각 요청(그 요청을 만든 run), 계획 검토(플래너 run)

11A.5 CLI 쪽에 남는 가려지지 않은 원문 [M0-10]

SDK 메시지 밖에도 가려지지 않은 원문이 세 군데 남습니다(M0 실측).







위치



내용



크기



처리





~/.claude/projects/<cwd 인코딩>/<session>.jsonl



CLI 세션 기록. resume에 필요합니다



SDK 메시지 합의 약 3~4배



목표가 끝날 때까지 둡니다(resume에 필요). 종료 정리(7장 8번)에서 지웁니다. 우리 원문(11A.3)이 이것을 대신합니다





~/.claude/projects/<cwd 인코딩>/<session>/tool-results/*.txt



잘리기 전 큰 도구 출력 원본



수 MB까지(M0: 3MB 그대로)



run이 끝나면 데몬이 읽어 redact()로 가린 뒤 run_messages(type='tool_result_file') 행으로 넣습니다. 기존 tool_result와는 tool_use_id로 잇습니다. 파일 하나에 상한 8MB를 두고, 넘는 부분은 앞뒤 1MB만 남기고 "중략(n bytes)"으로 줄입니다. 원본은 종료 정리에서 지웁니다





/private/tmp/claude-<uid>/<cwd 인코딩>/



run_in_background 출력



다양



작업이 끝날 때 지웁니다





세 위치 모두 백업 대상(16장)에서 뺍니다. 백업은 data/와 backups/만 합니다.



데몬이 시작할 때, 끝난 목표의 세션 디렉터리가 남아 있으면 정리합니다(크래시 대비).



세션 디렉터리를 우리 쪽 경로로 옮기는 방법(CLAUDE_CONFIG_DIR 등)은 쓰지 않습니다. 로그인 위치까지 함께 바뀌어 3.3의 인증 분기가 흔들리기 때문입니다.



bashOutputMaxChars는 기본값(30,000자)으로 둡니다. 키우면 SDK 메시지와 DB가 커지고, 줄이면 모델이 보는 내용이 줄어듭니다.

12. 공유 메모리 (공장 사이)





제안: 플래너가 회고 때 propose_knowledge로 제안합니다. 사람이 직접 쓸 수도 있습니다. 제안자로 run 또는 operator가 기록됩니다.



승인: 주인만 합니다. 승인되지 않은 항목은 어디에도 주입하지 않습니다.



주입: 세션을 시작할 때 approved 항목 중 global과 해당 레포 항목을 최신순으로, 약 2천 토큰 안에서 systemPrompt.append에 넣습니다. 모든 공장이 같은 DB를 읽으므로 따로 동기화할 필요가 없습니다.



규칙으로 옮기기: 반복해서 쓰는 결정 규칙은 주인이 knowledge에서 rules로 옮길 수 있습니다.



레포 CLAUDE.md는 건드리지 않습니다. 바꿔야 하면 목표로 등록해 PR로 처리합니다.

13. 이용 조건 위험을 줄이는 운영 원칙 (개인 구독)





Consumer Terms는 API 키나 Anthropic이 명시적으로 허용한 경우를 빼고, 자동화되거나 사람이 아닌 수단으로 접근하는 것을 제한합니다(Consumer Terms).



Claude Code 법률 페이지 원문(M0에서 확인 [M0-16], legal-and-compliance)





"Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."



"Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication … Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users."



이 시스템은 주인이 자기 계정으로 자기 일에 쓰는 도구입니다. 다른 사람에게 제공하는 제품이 아니므로 둘째 문구의 "on behalf of their users"에 해당하지 않도록 운영합니다. 다른 사람이 목표를 등록하거나 결과를 받는 용도로 넓히지 않습니다.



첫째 문구("ordinary, individual usage")는 무인 병렬 실행과 긴장 관계에 있습니다. 아래 원칙으로 그 정도를 낮춥니다.



구독으로 로그인하면 Agent SDK와 claude -p도 구독 한도에서 차감됩니다. 2026-06-15에 예고됐던 별도 크레딧 전환은 보류됐습니다(지원 문서).

운영 원칙은 아래와 같습니다.





목표는 주인이 "시작"을 누르고 계획을 승인해야 실행됩니다.



끝나면 멈춥니다. 다음 목표로 자동으로 넘어가지 않습니다.



동시 실행은 계정 전체에서 2개까지, 공장당 1개까지입니다.



야간 무인 연속 실행을 하지 않습니다. 선택 사항으로 settings.quiet_hours에는 새 run을 시작하지 않게 할 수 있습니다.



한도에 걸리면 정지합니다. 자동 재개는 최대 3회이고, 다른 계정으로 넘기지 않습니다.



계정은 주인 본인 것 하나만 씁니다. 실제로 그 계정으로 실행됐는지는 run마다 accountInfo()로 확인합니다.

14. 마일스톤 (MVP: 공장 1개, 레포 1개, 동시 실행 1개)







단계



산출물



완료 기준



기간





M0 사전 확인



확인 결과 메모(fullstack/reports/ai-factory-m0-results.md)



다른 Mac에서 끝남: 타입 제거, accountInfo(), auth status, result 필드, 한도 신호, 권한, 원문 경로, abort, PRAGMA, 법률 원문. 아이맥에서 남음: 사양, 비로그인 launchd 인증(A~D), pmset, tailscale 헤더 값. 결과로 3.3 분기 하나를 고르고 나서 M1을 시작합니다



남은 일 반나절





M1 데몬 핵심



SDK 버전 고정, 001 마이그레이션, db.ts(연결별 PRAGMA), 상태 머신(순수 함수), 플래너 run, 계획 계약 검증, implement run, push_branch·open_pr, runs와 계정 기록(4.2의 등록·대조, run 몫 비용), run_messages 저장과 redact.ts(fixture 테스트 포함)



sqlite3로 넣고 승인한 목표 1개가 연습용 레포에서 PR까지 갑니다. 모든 run에 계정, 공장, 세션이 남습니다. 모든 메시지가 가려진 상태로 저장되고 fixture 테스트를 통과합니다. 규칙을 어긴 push는 거부됩니다



4일





M2 대시보드



11.0의 MVP 목록: 통합 개입함, 주의 신호, 계획 검토, run 원문 화면, 목표 목록·등록·상세, 개요 카드, 설정 최소, API, SSE, 운영자 인증



대시보드만으로 등록, 시작, 계획 승인, 진행 확인, 원문 확인, PR 링크까지 됩니다. 처리할 일이 배지와 탭 제목에 보입니다. 목표를 계정으로 거를 수 있습니다



3일





M3 질문 줄이기와 운영



decisions, 가정, block, rules, 묶음 처리, 리뷰의 가정 판정, fix 루프, merge 감지, 한도 처리(resetsAt), 재시작 resume, launchd(3.3에서 고른 방식), 백업(~/.claude 제외), 정리(cwd 기반 고아 프로세스, CLI 쪽 원문 삭제), tool-results 합치기, 원문 보관 처리(gz), 디스크 상한, 원문 rsync 백업



작업 중 데몬을 kill한 뒤 이어서 완료됩니다. 가정이 리뷰에서 판정됩니다. 한도를 흉내 내면 정지합니다. 재부팅 뒤 자동으로 뜹니다. 보관된 run의 원문이 화면에서 그대로 보이고, 해시가 일치합니다



4일





M4 확장



자동 배분 규칙 전체, 공장 2, knowledge 주입, verify 역할



공장 2개가 각자 목표를 PR까지 진행합니다. 레포 잠금이 동작합니다. 승인된 교훈이 다른 공장 세션에 주입됩니다



3일





M5 대시보드 다음 단계



11.0의 "다음 단계" 목록(칸반, PR·CI 카드와 merge 준비 배지, diff 미리보기, 부분 수정 후 승인, 가정 판정 덮어쓰기, 묶음 처리, 사용량·한도 화면, 활동 기록, 운영 카드와 버튼, 템플릿·첨부, 규칙·knowledge 화면, 반응형, 원문 수동 정리)



각 기능이 화면에서 동작합니다



5~6일

MVP는 M0~M3, 약 2.5주로 유지합니다.





원문 저장은 M1(+약 반나절)과 M3(+약 반나절)에 나눠 넣었습니다. 그만큼 M2에서 활동 기록과 사용량 화면을 M5로 옮겨 맞췄습니다.



M1과 M3는 빠듯합니다. 넘치면 redact.ts와 원문 저장은 남기고, 보관 처리(gz)를 M4로 미룹니다. 미뤄도 DB에 hot 원문이 쌓일 뿐 데이터는 잃지 않습니다.



M4까지는 약 3주, M5까지는 약 4주입니다.

15. 테스트와 검증





단위 테스트(node:test)





상태 머신 전이 표: 전이 하나당 케이스 하나



배분 규칙: 레포 잠금, 담당 공장, 한도, 동점



계획 계약 검증: 필수 필드 누락, owned_paths 겹침



push_branch·open_pr의 브랜치 규칙



계정 식별 키 생성, 계정 불일치 시 run 중단



rules glob 매칭



마이그레이션 적용과 재적용



SDK 경계: query()를 감싼 얇은 어댑터를 둡니다. 테스트에서는 정해진 메시지 열을 돌려주는 가짜로 바꿔 끼웁니다. 메시지 열은 M0 실측 형태를 그대로 씁니다.





정상: init → rate_limit_event(allowed) → assistant… → result



resume: 누적 비용이 담긴 result



오류 result 뒤 예외: error_max_budget_usd



미로그인: success + is_error, authentication_failed



한도: rate_limit_event(rejected, resetsAt), terminal_reason: blocking_limit



permission_denied



비용 계산 테스트: 같은 세션의 run 세 개(첫 run, resume run, result 없이 중단된 run)의 합이 세션 누적값과 같은지 확인합니다 [M0-4].



통합(연습용 레포)





"README 한 줄 수정" 목표를 계획 승인부터 PR까지 돌립니다.



일부러 모호하게 쓴 목표를 넣어, 가정이 기록되고 리뷰에서 판정되는지 봅니다.



새 의존성이 필요한 목표를 넣어, rules가 바로 답하는지 봅니다.



고장 주입: 작업 중 데몬 kill, 한도 응답, DB busy, worktree 충돌, gh 인증 만료, 계정 불일치



완료 확인은 화면과 PR로 합니다. 대시보드 화면이 렌더되는지, PR이 실제로 생겼는지를 봅니다. API가 200을 주는 것만으로 완료로 보지 않습니다.

16. 운영





로그: 사람이 볼 이력은 events에 남깁니다. 프로세스 stdout은 logs/*.log에 두고 newsyslog로 7일 보관합니다.



백업





매일 03:00에 VACUUM INTO backups/factory-YYYYMMDD.db를 실행하고 14일 보관합니다. 원문은 보관 처리 뒤 DB 밖에 있으므로 DB 백업은 작게 유지됩니다(11A.3).



data/transcripts/는 매일 rsync -a로 증분 복사합니다. 파일이 바뀌지 않으므로 새 파일만 복사됩니다.



백업에서 빼는 것 [M0-10]: ~/.claude/(세션 JSONL, tool-results, 로그인 정보 .credentials.json), /private/tmp/claude-*. 모두 가려지지 않은 원문이나 자격증명입니다.



주 1회 DB 백업을 다른 디스크나 NAS로 복사합니다(경로는 주인이 정합니다).



복구 절차: 데몬 정지 → 파일 교체 → web 시작(마이그레이션 확인) → 데몬 시작



프로세스 정리 [M0-11]





run을 중단할 때는 abortController를 씁니다. M0에서 CLI는 약 2초 안에 끝났고, 포그라운드 자식과 run_in_background 자식도 함께 정리됐습니다.



그러나 ( … &)처럼 분리된 프로세스는 ppid 1인 고아로 남았고, cwd는 worktree였습니다. 그래서 cwd 기반 정리가 반드시 필요합니다.



방법: lsof -a -u factory -d cwd -Fpn으로 factory 사용자의 모든 프로세스 cwd를 한 번에 뽑고, worktree 경로로 시작하는 것만 골라 SIGTERM을 보냅니다. 5초 뒤에도 남아 있으면 SIGKILL을 보냅니다. lsof +D는 node_modules가 크면 느려서 쓰지 않습니다.



정리하는 때: run이 중단됐을 때, 작업이 끝났을 때, 목표가 끝났을 때(7장 8번), 데몬이 시작할 때(이전 실행이 남긴 고아). 정리한 pid와 명령은 events(kind='cleanup')에 남깁니다.



목표가 끝날 때 CLI 쪽 원문 디렉터리도 정리합니다(11A.5).



자원





8GB: 공장 1개, 동시 실행 1개



16GB: 공장 2개, 계정 전체 동시 실행 2개



새 run을 시작하기 전에 남은 메모리(vm_stat)가 기준보다 적으면 늦춥니다.



Claude 세션은 수백 MB, dev 서버는 1~2GB 이상으로 잡았습니다. 실측이 필요합니다.



디스크





worktree와 node_modules가 쌓입니다. 목표가 끝나면 지우고, 하루 한 번 남은 것을 정리합니다.



원문은 상한 transcript_quota_gb를 둡니다. 80%를 넘으면 주의 신호를 띄우고, 95%를 넘으면 새 run을 시작하지 않습니다. 자동으로 지우지는 않습니다(11A.3).



업그레이드: SDK와 CLI 버전은 고정합니다. 업그레이드는 연습용 레포 통합 테스트를 통과한 뒤에 합니다. 각 run에 sdk_version·cli_version을 기록해 두면 문제가 생겼을 때 버전을 추적할 수 있습니다.

17. 위험





이용 조건: 개인 구독을 자동화 실행하는 것은 회색지대입니다. 13장 원칙으로 줄이지만 없앨 수는 없습니다.



비로그인 환경의 인증: launchd로 띄운 factory 사용자의 키체인이 잠겨 있어 실행이 안 될 수 있습니다. 대안은 세 가지입니다: .credentials.json 대체 파일, setup-token, 자동 로그인(3.3 분기표). env에서 USER가 빠져도 같은 증상이 나므로 데몬이 직접 채웁니다.



node:sqlite가 RC 단계: 드라이버 코드를 한 파일에 모아 교체 비용을 낮춥니다.



SDK·CLI 변경: 버전을 고정하고, 어댑터 한 곳에 모으고, 통합 테스트로 확인합니다.



prompt injection(레포 내용, 이슈 텍스트): 허용 목록, push·gh·네트워크 차단, 토큰 범위 제한, push와 PR은 데몬만 실행하는 것으로 대응합니다.



가정의 품질: 같은 모델이 구현하고 리뷰해서 편향이 생길 수 있습니다. 최종 판단은 사람의 merge입니다. 가정 목록은 PR 본문에 공개합니다.



계정 식별 오류: subscriptionType 버그 이력이 있습니다. 그래서 식별에는 email과 org만 쓰고, 기대 계정과 다르면 정지합니다.



메모리 부족: dev 서버를 쓰는 검증 작업이 가장 큰 위험입니다. 동시 실행 상한과 메모리 확인으로 막습니다.



단일 장비: 아이맥 디스크가 망가지면 이력을 잃습니다. 백업을 다른 곳에 두고, 산출물은 GitHub PR에 남습니다.



원문 속 비밀 노출: 원문 전체를 저장하므로, 가리기에서 놓친 비밀이 디스크와 백업에 남을 수 있습니다.





대응은 세 겹입니다: 읽기 차단 → 알려진 값 치환 → 정규식. 원문 화면은 tailnet 안에서만 열리고, 원본 내려받기는 owner만 할 수 있으며 기록이 남습니다. 백업 대상지도 같은 수준으로 접근을 제한합니다.



CLI가 남기는 가려지지 않은 사본(세션 JSONL, tool-results, 백그라운드 출력)이 목표가 끝날 때까지 ~/.claude와 /private/tmp에 남습니다. 이것을 종료 정리와 백업 제외로 다룹니다(11A.5) [M0-10].



허용된 실행 명령(pnpm, 프로젝트 스크립트)이 내부에서 비밀 파일을 읽는 경로는 Read deny로 막지 못합니다. 그 출력이 원문에 들어오면 2·3번 방어에만 기댑니다 [M0-9].



에이전트 세션과 web·daemon이 같은 macOS 사용자로 돌기 때문에, 허용된 명령을 거치면 DB 파일에도 닿을 수 있습니다. Read(/Users/Shared/factory/**) deny가 막는 것은 직접 읽기뿐입니다.



알림을 켜지 않았을 때 생기는 대기: 주인이 대시보드를 보지 않으면 승인 대기가 길어집니다. 주의 신호로 줄이고, 개요에 "가장 오래 기다린 요청"을 보여 줍니다. 대기 시간은 이력으로 측정해 둡니다.

18. 확인 항목 (M0 결과 반영)

M0에서 확인함 (근거: /Users/hkyoo/.orca/bots/fullstack/reports/ai-factory-m0-results.md)





Node 24 타입 제거로 .ts를 실행하는 조건(2장)



accountInfo()의 실제 값: organization은 조직 이름, 구독 로그인에서 tokenSource 없음, USER가 없으면 미로그인(4.2)



claude auth status --json은 공식 문서에 있음. SDK 번들 CLI로 실행(4.2)



result 필드 29개. resume run의 비용·modelUsage는 세션 누적(7장, 5장)



한도 신호와 리셋 시각(rate_limit_event.resetsAt)(7장)



tailscale serve 신원 헤더(문서). 직접 접속은 위조 가능(11.3)



legal 페이지 원문(13장)



메시지 종류와 크기, 큰 출력이 잘리는지, CLI 쪽 사본(11A)



경로 glob deny가 의도대로 맞음. 읽기 전용 Bash도 같은 규칙으로 막힘(10장)



abort 뒤 고아 프로세스(16장), 연결별 PRAGMA(5장), strictMcpConfig의 필요성(10장)

아직 확인하지 못함





아이맥 사양(메모리, 디스크, macOS, Node) → 3.3 분기



비로그인 launchd에서 구독 인증(A·A′·B·C·D 중 무엇이 되는지) → 3.3 분기



setup-token 인증일 때 accountInfo()에 email이 나오는지 → 4.2 6번 분기



pmset 적용과 정전 뒤 자동 부팅 → 3.3 분기



tailscale 헤더의 실제 값 형식(한글 이름 RFC2047 인코딩)



실제 구현 run의 메시지 크기 분포(M3), dev 서버와 데몬의 메모리



SDK subagents의 병렬과 중첩. 운영 중에 result의 subagent_stats로 관찰합니다



model_usage_since_last_result가 앞으로도 유지되는지. 타입 정의에 없어서 차 계산(delta)을 대비책으로 둡니다



구독 한도가 실제로 rejected된 상황(운영 중에 관찰)

19. 출처





Agent SDK 개요: https://code.claude.com/docs/en/agent-sdk/overview



Agent SDK TypeScript 레퍼런스(query 옵션, accountInfo, 결과 메시지, env, 오류): https://code.claude.com/docs/en/agent-sdk/typescript



SDK 타입 선언(0.3.337. AccountInfo, rate_limit_event, bashOutputMaxChars): https://cdn.jsdelivr.net/npm/@anthropic-ai/claude-agent-sdk@0.3.337/sdk.d.ts



CLI 레퍼런스(claude auth status --json, authMethod 값): https://code.claude.com/docs/en/cli-reference



accountInfo subscriptionType 이슈(0.3.337에서 재현 안 됨): https://claudeissues.com/issue/22247-sdk-accountinfo-returns-misleading-subscriptiontype-claude-api-for-subscription



M0 결과 문서: /Users/hkyoo/.orca/bots/fullstack/reports/ai-factory-m0-results.md



Subagents: https://code.claude.com/docs/en/agent-sdk/subagents



권한 모드: https://code.claude.com/docs/en/permission-modes



권한 규칙: https://code.claude.com/docs/en/permissions



인증: https://code.claude.com/docs/en/authentication



환경 변수: https://code.claude.com/docs/en/env-vars



오류 메시지: https://code.claude.com/docs/en/errors



법률·준수: https://code.claude.com/docs/en/legal-and-compliance



Consumer Terms: https://www.anthropic.com/legal/consumer-terms



구독으로 Agent SDK 사용: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan



Node node:sqlite: https://nodejs.org/api/sqlite.html



Node node:zlib(gzip 스트림): https://nodejs.org/api/zlib.html



대시보드 고도화 후보 전체: plans/ai-factory-dashboard-upgrades.md