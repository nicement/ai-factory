const roleLabel = { planner: '마스터(계획)', implement: '구현', fix: '수정', review: '리뷰', verify: '검증' };
const REQUEST_KIND_LABELS = { plan_approval: '계획 승인', question: '질문', block: '막힘', merge_ready: '병합 준비', account_mismatch: '계정' };
const REQUEST_STATUS_LABELS = { open: '열림', answered: '답변됨', cancelled: '취소' };
function promptHtml(text) {
  const full = String(text ?? '');
  if (full.length <= 240) return '<div class="inbox-prompt">' + esc(full) + '</div>';
  const lines = full.split('\n').filter(Boolean);
  const head = lines.slice(0, 2).join('\n');
  const decision = lines.find(l => l.startsWith('결정할 것'));
  const summary = decision && !head.includes(decision) ? head + '\n' + decision : head;
  return '<div class="inbox-prompt">' + esc(summary) + '</div>' +
    '<details><summary class="muted">자세히 보기</summary><div class="inbox-prompt">' + esc(full) + '</div></details>';
}
function shortPath(value) {
  const text = String(value ?? '');
  if (!text) return '-';
  const parts = text.split('/').filter(Boolean);
  if (parts.length <= 2) return text;
  return '…/' + parts.slice(-2).join('/');
}
function livenessLabel(r) {
  const age = r.evidence_age_seconds;
  const ageText = age === null || age === undefined ? '' : age < 60 ? ' · ' + age + '초 전' : ' · ' + Math.floor(age / 60) + '분 전';
  if (r.liveness === 'stale') return '활동 없음 (긴 도구 실행일 수 있음)' + ageText;
  if (r.liveness === 'unverifiable') return '출력 증거 없음 — 실행 중인지 확인 불가' + ageText;
  if (r.liveness === 'exited') return '종료됨';
  return '수행 중' + (r.evidence_at ? ' · 마지막 활동' + ageText : '');
}
function overviewHtml(o) {
  const a = o.attention;
  const activeRuns = o.active_runs || [];
  const activeHtml = activeRuns.length
    ? activeRuns.map(r =>
         '<div class="agent-row">' + (r.liveness === 'live' ? '<span class="pulse"></span>' : '') + '<b>' + esc(roleLabel[r.role] || r.role) + '</b> ' + esc(livenessLabel(r)) + ' ' +
        '<a href="#/goals/' + r.goal_id + '">' + esc(r.goal_title || ('목표 ' + r.goal_id)) + '</a> ' +
        '<span class="muted">' + esc(r.factory_id) + ' · ' + esc((r.provider ? r.provider + '/' : '') + (r.model || '-')) + ' · ' + elapsedText(r.started_at) + ' 경과</span>' +
        (r.last_tool ? '<div class="muted">지금: ' + esc(r.last_tool) + (r.last_preview ? ' — ' + esc(shortText(r.last_preview, 100)) : '') + '</div>' : '<div class="muted">아직 도구 호출이 없습니다.</div>') +
        '</div>').join('')
    : '<p class="muted">지금 수행 중인 에이전트가 없습니다.</p>';
  const statusOrder = ['draft', 'queued', 'planning', 'plan_review', 'running', 'reviewing', 'fixing', 'waiting_human', 'limited', 'paused', 'ready_to_merge', 'done', 'failed', 'cancelled'];
  const totalGoals = Object.values(o.goals_by_status).reduce((s, c) => s + c, 0) || 1;
  const statusBars = statusOrder.filter(s => o.goals_by_status[s]).map(s => {
    const c = o.goals_by_status[s];
    const pct = Math.round((c / totalGoals) * 100);
    return '<div class="bar-row"><span class="bar-label"><a href="#/kanban">' + esc(statusLabel(s)) + '</a></span>' +
      '<span class="bar-track"><span class="bar-fill status-bg-' + esc(s) + '" style="width:' + pct + '%"></span></span>' +
      '<span class="bar-num">' + esc(c) + '</span></div>';
  }).join('') || '<p class="muted">목표가 없습니다.</p>';
  const factoryRows = o.factories.map(f => {
    const budget = f.daily_budget_usd ? ' / ' + fmtMoney(f.daily_budget_usd) : '';
    const pct = f.daily_budget_usd ? Math.min(100, Math.round((f.today_cost_usd / f.daily_budget_usd) * 100)) : 0;
    return '<tr><td>' + esc(f.id) + '</td><td>' + esc(f.label) + '</td><td>' + esc(f.status) + '</td><td>' +
      esc(f.active_goals) + ' / ' + esc(f.max_concurrency) + '</td><td>' + fmtMoney(f.today_cost_usd) + budget +
      (f.daily_budget_usd ? '<span class="bar-track small"><span class="bar-fill" style="width:' + pct + '%"></span></span>' : '') +
      '</td><td>' + esc(f.heartbeat_at) + '</td></tr>';
  }).join('');
  const accountRows = o.accounts.map(c =>
    '<tr><td>' + esc(c.display_name) + '</td><td>' + esc(c.limit_status) + '</td><td>' +
    expiryCell(c.login_expires_at, c.login_expires_in_days) + '</td><td>' + esc(c.runs_today) + '</td></tr>').join('');
  return (activeRuns.length ? '<section><h2>수행 중 에이전트 (' + esc(activeRuns.length) + ')</h2>' + activeHtml + '</section>' : '') + '<div class="cockpit"><div>' + '<div class="cards">' +
    '<div class="card"><div class="num">' + esc(activeRuns.length) + '</div><div><a href="#/kanban">수행 중 에이전트</a></div>' +
    '<div class="muted">동시 실행 상한 ' + esc(o.account.max_concurrency) + ' · 공장 2 ' + (o.account.factory2_enabled ? '켜짐' : '꺼짐') + '</div></div>' +
    '<div class="card"><div class="num">' + esc(a.total) + '</div><div><a href="#/inbox">처리할 일</a></div>' +
    '<div class="muted"><a href="#/inbox?kind=plan_approval">계획 승인 ' + esc(a.plan_approval) + '</a> · <a href="#/inbox?kind=question">질문 ' + esc(a.question) + '</a> · <a href="#/inbox?kind=block">막힘 ' + esc(a.block) + '</a> · <a href="#/inbox?kind=merge_ready">병합 준비 ' + esc(a.merge_ready) + '</a> · 댓글 대기 ' + esc(o.pending_comments || 0) + '</div></div>' +
    '<div class="card"><div class="num">' + fmtMoney(o.today_cost_usd || 0) + '</div><div><a href="#/usage">오늘 비용</a></div><div class="muted">현지 날짜 기준</div>' +
    '<div class="muted">오늘 run ' + esc(o.today_runs || 0) + '개</div></div>' +
    '<div class="card"><div class="num">' + (o.oldest_open_minutes === null ? '-' : esc(o.oldest_open_minutes) + '분') + '</div><div><a href="#/inbox">가장 오래 기다린 요청</a></div></div></div>' +
    '<section><h2><a href="#/kanban">목표 상태</a></h2>' + statusBars + '</section>' +
    (o.update_info && o.update_info.behind ? '<section><p class="gate-closed">새 버전 ' + esc(o.update_info.latest_tag || '') + '이 있습니다.' + (o.update_info.current_tag ? ' 현재 ' + esc(o.update_info.current_tag) + ' ·' : '') + ' ' + esc(o.update_info.behind) + '개 커밋 뒤입니다. <button id="update-btn" class="primary">업데이트</button> <span id="update-msg" class="muted"></span></p></section>' : (o.update_info && o.update_info.current_tag ? '<section><p class="muted">현재 버전 ' + esc(o.update_info.current_tag) + (o.update_info.latest_tag && o.update_info.latest_tag !== o.update_info.current_tag ? ' · 최신 릴리즈 ' + esc(o.update_info.latest_tag) : ' · 최신입니다') + '</p></section>' : '')) +
    '</div><div><section><h2>함대</h2>' + (o.github_account ? '<p class="muted">GitHub 계정: ' + esc(o.github_account) + ' (레포와 PR은 이 계정으로 만들어집니다)</p>' : '') + '<div class="fleet">' +
    ((o.fleet || []).map(g => {
      const run = activeRuns.find(r => r.goal_id === g.id);
      const pct = g.tasks_total ? Math.round((g.tasks_done / g.tasks_total) * 100) : 0;
      return '<a class="fleet-card" data-goal-select="' + g.id + '" href="#/goals/' + g.id + '">' +
        '<div class="fleet-head"><b>' + esc(g.title) + '</b><span class="kind">' + esc(statusLabel(g.status)) + '</span></div>' +
        (run ? '<div class="agent-row">' + (run.liveness === 'live' ? '<span class="pulse"></span>' : '') + esc(roleLabel[run.role] || run.role) + ' ' + esc(livenessLabel(run)) + ' · ' + esc((run.provider ? run.provider + '/' : '') + (run.model || '-')) + '</div>' : '') +
        '<span class="bar-track"><span class="bar-fill status-bg-' + esc(g.status) + '" style="width:' + pct + '%"></span></span>' +
        '<div class="muted">단계: 계획 → 승인 → 실행 → 리뷰 → 완료 · 현재 ' + esc(statusLabel(g.status)) + '</div>' +
        '<div class="muted">작업 ' + esc(g.tasks_done) + '/' + esc(g.tasks_total) + ' · 비용 ' + fmtMoney(g.cost_usd) + '</div>' +
        '<div class="fleet-gate">' + (g.plan_approved ? '<span class="gate-open">승인 게이트 통과</span>' : '<span class="gate-closed">승인 게이트 대기 — 실행 불가</span>') +
        ' <span class="muted">사람 개입 ' + esc(g.human_questions || 0) + '회 · 마스터 자동 해결 ' + esc(g.master_resolved || 0) + '회</span></div>' +
        (g.last_message ? '<div class="fleet-msg">' + esc(shortText(g.last_message, 120)) + '</div>' : '') +
        '</a>';
    }).join('') || '<p class="muted">진행 중인 목표가 없습니다.</p>') +
    '</div></section>' +
    '</div></div>';
}
function goalsHtml(goals, query) {
  const rows = goals.map(g =>
    '<tr><td class="muted">#' + g.id + '</td><td><a href="#/goals/' + g.id + '">' + esc(g.title) + '</a></td><td><span class="kind status-' + esc(g.status) + '">' + esc(statusLabel(g.status)) + '</span></td>' +
    '<td>' + (g.tasks_total ? esc(g.tasks_done) + '/' + esc(g.tasks_total) : '<span class="muted">-</span>') + '</td><td>' +
    esc(g.factory_id) + '</td><td>' + esc(g.repo_name) + '</td><td>' + esc(g.priority) + '</td><td>' + fmtMoney(g.cost_usd) + '</td><td>' + shortTs(g.created_at) + '</td></tr>').join('');
  const repos = query.repos.map(r => '<option value="' + r.id + '">' + esc(r.name) + '</option>').join('') +
    '<option value="new">+ 새 레포 만들기</option>' +
    '<option value="clone">+ 기존 레포 가져오기</option>';
  const emptyRow = goals.length ? '' : '<tr><td colspan="9" class="muted">목표가 없습니다. 목표를 등록하면 여기에 나타납니다.</td></tr>';
  return '<section><details><summary><h1 style="display:inline">+ 새 목표 등록</h1></summary>' +
    '<label>제목 * <input id="g-title" aria-label="목표 제목" placeholder="예: 로그인 오류 수정" size="40"></label> ' +
    '<label>레포 <select id="g-repo" aria-label="레포">' + repos + '</select></label> ' +
    '<span id="g-repo-new" hidden><label>레포 이름 <input id="g-repo-name" aria-label="새 레포 이름" placeholder="owner/name 또는 이름" size="26"></label> ' +
    '<label>공개 범위 <select id="g-repo-visibility" aria-label="공개 범위"><option value="private">private</option><option value="public">public</option></select></label></span> ' +
    '<label>우선순위 <input id="g-priority" aria-label="우선순위" type="number" value="0" style="width:70px"></label> ' +
    '<label>예산($) <input id="g-budget" aria-label="예산 달러" type="number" step="0.01" placeholder="비우면 제한 없음"></label> ' +
    '<br><label>본문 * <textarea id="g-body" aria-label="목표 본문" rows="3" cols="80" placeholder="무엇을, 왜, 어디까지 할지 적으세요. 보고서만 원하면 PR 만들지 말라고 적으세요."></textarea></label><br>' +
    '<button class="primary" id="g-create">등록</button> <span id="g-msg" class="muted" aria-live="polite"></span> ' +
    '<button id="g-example">예시 채우기</button>' +
    (loggedIn ? '' : '<p class="muted">등록하려면 먼저 로그인하세요.</p>') + '</details></section>' +
    '<section><h2>목표 목록</h2>' +
    '<label>상태 <select id="f-status" aria-label="상태 필터"><option value="">전체</option>' +
    ['draft','queued','planning','plan_review','running','reviewing','fixing','waiting_human','ready_to_merge','done','paused','limited','failed','cancelled'].map(s => '<option value="' + s + '">' + esc(statusLabel(s)) + '</option>').join('') +
    '</select></label> <label>공장 <input id="f-factory" aria-label="공장 필터" size="6"></label> ' +
    '<button id="f-apply">필터</button>' +
    '<table><tr><th>#</th><th>제목</th><th>상태</th><th>진행</th><th>공장</th><th>레포</th><th>우선순위</th><th>비용</th><th>등록</th></tr>' + rows + emptyRow + '</table></section>';
}
function goalControlsHtml(status, pending) {
  if (pending && pending.length) return '<span class="muted">데몬 적용 대기 중…</span> ';
  const pause = '<button data-control="pause">일시정지</button> ';
  const cancel = '<button data-control="cancel" class="danger">취소</button> ';
  if (status === 'cancelled') {
    return '<button class="primary" data-control="retry" data-resume-to="queued">다시 시작</button> ';
  }
  if (status === 'done') {
    return '<span class="muted">종료된 목표입니다.</span> ';
  }
  if (status === 'paused') {
    return '<button class="primary" data-control="resume" data-resume-to="auto">재개</button> ' + cancel;
  }
  if (status === 'failed' || status === 'waiting_human') {
    return '<button class="primary" data-control="retry" data-resume-to="queued">재시도</button> ' + cancel;
  }
  if (status === 'limited') {
    return '<span class="muted">사용량 한도 회복을 기다리는 중입니다.</span> ' + cancel;
  }
  if (status === 'ready_to_merge') {
    return '<span class="muted">PR merge는 GitHub에서 하세요.</span> ' + cancel;
  }
  return pause + cancel;
}
function planStatusLabel(s) {
  return { proposed: '승인 대기', approved: '승인됨', rejected: '반려됨' }[s] || s;
}
function taskStatusLabel(s) {
  return { todo: '대기', running: '실행 중', done: '완료', failed: '실패', cancelled: '취소' }[s] || s;
}
function parseJsonSafe(text) {
  try { return JSON.parse(text); } catch { return null; }
}
function goalDetailHtml(d) {
  const activeHtml = (d.active_runs && d.active_runs.length)
    ? '<div class="agent-row">' + d.active_runs.map(r => (r.liveness === 'live' ? '<span class="pulse"></span>' : '') + esc(roleLabel[r.role] || r.role) + ' ' + esc(livenessLabel(r)) + ' · ' + esc((r.provider ? r.provider + '/' : '') + (r.model || '-')) + ' · ' + elapsedText(r.started_at) + ' 경과').join(', ') + '</div>'
    : '';
  const g = d.goal;
  const latestPlan = d.plans[0];
  let planSection;
  if (latestPlan) {
    const parsed = parseJsonSafe(latestPlan.body) || {};
    const planTasks = (parsed.tasks || []).map(t =>
      '<div class="plan-task"><details><summary><b>' + esc(t.key) + ' ' + esc(t.title) + '</b></summary>' +
      (t.contract && t.contract.spec ? '<div>' + esc(t.contract.spec) + '</div>' : '') +
      (t.contract && t.contract.acceptance ? '<div class="muted">완료 기준: ' + esc(t.contract.acceptance) + '</div>' : '') +
      (t.contract && t.contract.verify_cmd ? '<div class="muted">검증: <code>' + esc(t.contract.verify_cmd) + '</code></div>' : '') +
      '</details></div>').join('');
    const planDecisions = (parsed.decisions || []).map(x =>
      '<div class="muted">결정 · ' + esc(x.topic) + ': ' + esc(x.choice) + (x.rationale ? ' (' + esc(x.rationale) + ')' : '') + '</div>').join('');
    const history = d.plans.slice(1).map(p =>
      '<div class="muted">v' + esc(p.version) + ' ' + esc(planStatusLabel(p.status)) + ' · ' + esc(p.summary) + '</div>').join('');
    planSection = '<div><b>v' + esc(latestPlan.version) + ' · ' + esc(planStatusLabel(latestPlan.status)) + ' · ' + (parsed.deliverable === 'report' ? '보고서 목표 (PR 없음)' : '코드 변경 목표') + '</b>' +
      (latestPlan.status === 'proposed' ? ' <a class="btn" href="#/plans/' + latestPlan.id + '">검토하고 승인</a>' : '') +
      '<details><summary>' + esc(shortText(latestPlan.summary, 200)) + '</summary><p>' + esc(latestPlan.summary) + '</p></details>' + planDecisions + planTasks + (history ? '<details><summary class="muted">이전 계획 (' + esc(d.plans.length - 1) + ')</summary>' + history + '</details>' : '') + '</div>';
  } else if (g.status === 'planning' || g.status === 'queued' || g.status === 'draft') {
    planSection = '<p class="muted">아직 계획이 없습니다. 플래너가 계획을 제출하면 여기에 나타납니다.</p>';
  } else if (g.status === 'waiting_human' || g.status === 'failed') {
    planSection = '<p class="muted">계획이 제출되지 않았습니다. 플래너가 계획을 내지 못하고 멈춘 상태입니다. 개입함에서 다시 시작하면 계획부터 다시 세웁니다.</p>';
  } else {
    planSection = '<p class="muted">계획이 없습니다.</p>';
  }
  const taskRows = d.tasks.map(t => {
    const contract = parseJsonSafe(t.contract) || {};
    return '<tr><td>' + esc(t.key) + '</td><td class="pre-wrap"><details><summary>' + esc(t.title) + '</summary>' +
      (contract.spec ? '<div class="muted">' + esc(contract.spec) + '</div>' : '') +
      (contract.verify_cmd ? '<div class="muted">검증: <code>' + esc(contract.verify_cmd) + '</code></div>' : '') +
      '</details></td><td><span class="kind status-' + esc(t.status) + '">' + esc(taskStatusLabel(t.status)) + '</span></td><td>' + esc(t.attempts) + '</td><td class="muted">' + esc(t.branch || '-') + '</td></tr>';
  }).join('');
  const decRows = d.decisions.map(x => {
    let action = '';
    if (x.source === 'assumption' && x.status === 'pending_review') {
      action = ' <button data-override="' + x.id + '" data-verdict="accepted">받아들이기</button> <button data-override="' + x.id + '" data-verdict="rejected" class="danger">거부</button>';
    }
    const source = { plan: '계획', assumption: '가정', human: '사람' }[x.source] || x.source;
    const status = { accepted: '받아들임', rejected: '거부', pending_review: '검토 대기', active: '적용 중' }[x.status] || x.status;
    return '<tr><td>' + esc(x.topic) + '</td><td>' + esc(x.choice) +
      (x.rationale ? '<div class="muted">' + esc(x.rationale) + '</div>' : '') +
      '</td><td>' + esc(source) + '</td><td>' + esc(status) + '</td><td>' + action + '</td></tr>';
  }).join('');
  const artRows = d.artifacts.map(a => {
    const ref = /^https?:\/\//.test(a.ref || '')
      ? '<a href="' + esc(a.ref) + '" target="_blank" rel="noreferrer">' + esc(a.ref) + '</a>'
      : esc(a.ref);
    const kind = { pr: 'PR', branch: '브랜치', commit: '커밋', review: '리뷰', file: '파일', report: '보고서' }[a.kind] || a.kind;
    return '<tr><td>' + esc(kind) + '</td><td>' + ref + '</td><td>' + esc(a.note) + '</td><td>' + shortTs(a.created_at) + '</td></tr>';
  }).join('');
  const reportMessages = (d.messages || []).filter(m => m.kind === 'report');
  const reportSection = reportMessages.length
    ? '<section data-tab="기록"><h2>보고서</h2>' + reportMessages.map(m => renderMarkdown(m.body)).join('') + '</section>'
    : '';
  const reqRows = d.requests.map(r =>
    '<tr><td>' + esc(REQUEST_KIND_LABELS[r.kind] || r.kind) + '</td><td class="pre-wrap">' + promptHtml(r.prompt) + '</td><td>' + esc(REQUEST_STATUS_LABELS[r.status] || r.status) + '</td><td class="pre-wrap">' + esc(shortText(r.answer, 240)) + '</td></tr>').join('');
  const tasksDone = d.tasks.filter(t => t.status === 'done').length;
  return '<section><h1>' + esc(g.title) + '</h1><p>' + esc(g.body) + '</p>' + activeHtml +
    '<p><span class="kind status-' + esc(g.status) + '">' + esc(statusLabel(g.status)) + '</span> <span class="muted">공장 ' + esc(g.factory_id) + ' · 레포 ' + esc(g.repo_name) +
    ' · 작업 ' + esc(tasksDone) + '/' + esc(d.tasks.length) + ' · 비용 ' + fmtMoney(d.cost_usd) + ' · run ' + esc(d.run_count) + '개</span></p>' +
    goalControlsHtml(g.status, d.pending_controls) +
    (g.status === 'done' || g.status === 'cancelled' ? '' : '<label>예산($) <input id="goal-budget" aria-label="목표 예산 달러" type="number" min="0" step="0.01" placeholder="제한 없음" value="' + esc(g.budget_usd === null ? '' : g.budget_usd) + '"></label> <button id="goal-budget-save">예산 저장</button> ') +
    '<span id="ctl-msg" class="muted" aria-live="polite"></span></section>' +
    '<div class="tabs" role="tablist">' +
    [['작업', d.tasks.length], ['대화', (d.messages || []).length], ['계획', d.plans.length], ['기록', d.artifacts.length]].map(([label, count], i) => '<button data-goal-tab="' + label + '"' + (i === 0 ? ' class="active"' : '') + '>' + label + ' ' + count + '</button>').join('') +
    '</div>' +
    '<section data-tab="계획"><details><summary><h2 style="display:inline">결정과 가정 (' + esc(d.decisions.length) + ')</h2></summary><table><tr><th>주제</th><th>선택</th><th>출처</th><th>상태</th><th></th></tr>' + (decRows || '<tr><td colspan="5" class="muted">결정과 가정이 없습니다. 계획이 승인되거나 세션이 가정을 기록하면 여기에 나타납니다.</td></tr>') + '</table></details></section>' +
    '<section data-tab="계획"><h2>계획</h2>' + planSection + '</section>' +
    '<section data-tab="작업"><h2>작업</h2><table><tr><th>key</th><th>제목</th><th>상태</th><th>시도</th><th>브랜치</th></tr>' + (taskRows || '<tr><td colspan="5" class="muted">작업이 없습니다. 계획이 승인되면 작업이 만들어집니다.</td></tr>') + '</table></section>' +
    '<section data-tab="대화"><h2>마스터와 에이전트 대화</h2><div id="goal-messages">' +
    ((d.messages || []).filter(m => m.kind !== 'report').map(m => {
      const labels = { master: '마스터', agent: '에이전트', human: '나', system: '시스템' };
      const cls = m.author === 'human' ? ' right' : '';
      const bubble = m.author === 'human' ? 'user' : (m.author === 'master' ? 'agent' : 'tool');
      return '<div class="chat-row' + cls + '"><div class="bubble ' + bubble + '">' +
        '<span class="kind">' + esc(labels[m.author] || m.author) + '</span>' + (m.body.length > 300 ? '<details><summary>' + esc(shortText(m.body, 200)) + '</summary>' + renderMarkdown(m.body) + '</details>' : renderMarkdown(m.body)) +
        '<div class="muted">' + shortTs(m.created_at) + '</div></div></div>';
    }).join('') || '<p class="muted">아직 대화가 없습니다. 계획 제출, 작업 완료, 리뷰, 마스터 판단이 여기에 기록됩니다.</p>') +
    '</div></section>' +
    reportSection +
    '<section data-tab="기록"><details><summary><h2 style="display:inline">산출물 (' + esc(d.artifacts.length) + ')</h2></summary><table><tr><th>종류</th><th>ref</th><th>비고</th><th>생성</th></tr>' + (artRows || '<tr><td colspan="4" class="muted">산출물이 없습니다. 작업이 끝나면 브랜치와 PR이 여기에 나타납니다.</td></tr>') + '</table></details></section>' +
    '<section data-tab="기록"><h2>PR</h2><div id="pr-card"><span class="muted">불러오는 중…</span></div></section>' +
    '<section data-tab="기록"><h2>diff 미리보기</h2><div id="diff-view"><span class="muted">불러오는 중…</span></div></section>' +
    '<section data-tab="기록"><details><summary><h2 style="display:inline">첨부</h2></summary><div id="attachments"></div>' +
    '<input type="file" id="att-file" aria-label="첨부 파일"> <button id="att-upload">올리기</button> <span id="att-msg" class="muted" aria-live="polite"></span></details></section>' +
    '<section data-tab="기록"><details><summary><h2 style="display:inline">요청 (' + esc(d.requests.length) + ')</h2></summary><table><tr><th>종류</th><th>내용</th><th>상태</th><th>답변</th></tr>' + (reqRows || '<tr><td colspan="4" class="muted">요청이 없습니다.</td></tr>') + '</table></details></section>' +

    '<section data-tab="대화"><h2>마스터에게 댓글</h2><div id="comments">' +
    ((d.comments || []).map(c =>
      '<div class="chat-row' + (c.author === 'human' ? ' right' : '') + '"><div class="bubble ' + (c.author === 'human' ? 'user' : 'agent') + '">' +
      '<span class="kind">' + (c.author === 'human' ? '나' : '마스터') + '</span>' + renderMarkdown(c.body) +
      (c.author === 'human' && !c.answered_at ? '<div class="muted">마스터 답변 대기 중</div>' : '') +
      '</div></div>').join('') || '<p class="muted">댓글이 없습니다. 마스터 세션에게 묻거나 지시할 내용을 적어주세요.</p>') +
    '</div><div class="inbox-actions"><input id="comment-input" aria-label="마스터에게 댓글" placeholder="마스터에게 댓글" size="48">' +
    '<button id="comment-send" class="primary">댓글 달기</button><span id="comment-msg" class="muted" aria-live="polite"></span></div></section>' +
    '<section><details><summary><h2 style="display:inline">run · 이벤트</h2></summary><h3 id="runs-heading">run</h3><div id="runs"></div><h3 id="events-heading">이벤트</h3><div id="events"></div></details></section>';
}
function planHtml(p) {
  const parsed = p.plan.parsed || {};
  const tasks = (parsed.tasks || []).map(t =>
    '<tr><td>' + esc(t.key) + '</td><td>' + esc(t.kind) + '</td><td>' + esc(t.title) + '</td><td>' + esc(t.contract && t.contract.verify_cmd) + '</td></tr>').join('');
  const decisions = (parsed.decisions || []).map(x =>
    '<tr><td>' + esc(x.topic) + '</td><td>' + esc(x.choice) + '</td><td>' + esc(x.rationale) + '</td></tr>').join('');
  const validation = (p.validation || []).map(e => '<li>' + esc(e) + '</li>').join('');
  const proposed = p.plan.status === 'proposed';
  const editTasks = (parsed.tasks || []).map(t =>
    '<div><b>' + esc(t.key) + '</b> 제목 <input data-task-title="' + esc(t.key) + '" aria-label="작업 제목 ' + esc(t.key) + '" value="' + esc(t.title) + '" size="30"> ' +
    'verify_cmd <input data-task-verify="' + esc(t.key) + '" aria-label="verify_cmd ' + esc(t.key) + '" value="' + esc(t.contract && t.contract.verify_cmd) + '" size="40"></div>').join('');
  const editDecisions = (parsed.decisions || []).map(x =>
    '<div><b>' + esc(x.topic) + '</b> 선택 <input data-decision-choice="' + esc(x.topic) + '" aria-label="결정 선택 ' + esc(x.topic) + '" value="' + esc(x.choice) + '" size="30"></div>').join('');
  return '<section><h1>계획 검토 v' + esc(p.plan.version) + ' — ' + esc(p.plan.goal_title) + '</h1>' +
    '<p>' + esc(p.plan.summary) + '</p><p class="muted">상태 ' + esc(statusLabel(p.plan.status)) + ' · 목표 상태 ' + esc(statusLabel(p.plan.goal_status)) + '</p>' +
    '<h2>작업</h2><table><tr><th>key</th><th>종류</th><th>제목</th><th>verify_cmd</th></tr>' + tasks + '</table>' +
    '<h2>결정</h2><table><tr><th>주제</th><th>선택</th><th>근거</th></tr>' + decisions + '</table>' +
    '<h2>검증 결과</h2>' + (validation ? '<ul>' + validation + '</ul>' : '<p>통과</p>') +
    (proposed ? '<h2>부분 수정</h2><p class="muted">승인 전에 요약·작업 제목·verify_cmd·결정 선택을 고칠 수 있습니다. 저장하면 다시 검증합니다.</p>' +
      '요약 <input id="plan-summary" aria-label="계획 요약" value="' + esc(p.plan.summary) + '" size="60"><br>' + editTasks + editDecisions +
      '<br><button id="plan-save">수정 저장</button> <span id="plan-msg" class="muted" aria-live="polite"></span><br><br>' +
      '<p>승인하면 작업이 만들어지고 목표가 바로 실행됩니다. 반려하면 계획 단계로 돌아갑니다.</p>' +
      '<button class="primary" id="plan-approve">승인</button> <label>반려 의견 (선택 사항) <input id="reject-note" aria-label="반려 의견, 선택 사항" placeholder="반려 의견"></label> <button class="danger" id="plan-reject">반려</button>' : '') +
    '</section>';
}
function inboxHtml(data, kind) {
  const kindLabels = REQUEST_KIND_LABELS;
  const counts = data.counts || {};
  const allTotal = counts.total ?? data.total;
  const tabs = [['', '전체'], ...Object.entries(kindLabels)];
  const tabHtml = tabs.map(([k, label]) => {
    const count = k === '' ? allTotal : (counts[k] ?? 0);
    const disabled = k !== '' && count === 0 && kind !== k;
    return '<button data-kind="' + k + '" class="' + (kind === k ? 'active' : '') + '"' + (disabled ? ' disabled' : '') + '>' + label + ' (' + esc(count) + ')</button>';
  }).join(' ');
  const rows = data.items.map(item => {
    const isNew = !seenInboxIds.has(item.source + ':' + item.id);
    const link = item.plan_id ? ' <a class="btn" href="#/plans/' + item.plan_id + '">검토</a>' : '';
    const goalLink = item.goal_id ? ' <a href="#/goals/' + item.goal_id + '">목표</a>' : '';
    const batchable = (item.source === 'request' && item.kind !== 'plan_approval') || item.source === 'block';
    const batchBox = batchable ? '<input type="checkbox" aria-label="묶음 처리 선택" data-batch-source="' + item.source + '" data-batch-id="' + item.id + '" data-batch-kind="' + item.kind + '"> ' : '';
    let action = '';
    if (item.source === 'request' && item.kind === 'question') {
      action = ' <button class="primary" data-answer="' + item.id + '" data-answer-text="다시 시작">다시 시작</button>' +
        ' <input data-answer-for="' + item.id + '" aria-label="추가 지시" placeholder="추가 지시 (선택)" size="32">' +
        ' <button data-answer="' + item.id + '">지시하고 재개</button>';
    } else if (item.source === 'request' && item.kind === 'merge_ready') {
      action = ' <button data-answer="' + item.id + '" data-answer-text="merged">merge 완료 표시</button>';
    } else if (item.source === 'request' && item.kind === 'account_mismatch') {
      action = ' <button data-answer="' + item.id + '" data-answer-text="acknowledged">확인</button>';
    } else if (item.source === 'block') {
      action = ' <input data-answer-for="' + item.id + '" aria-label="막힘 해결 방법" placeholder="해결 방법"> <button data-block="' + item.id + '">해결</button>';
    } else if (item.source === 'assumption') {
      action = ' <button class="primary" data-override="' + item.id + '" data-verdict="accepted">받아들이기</button> <button data-override="' + item.id + '" data-verdict="rejected" class="danger">거부</button>';
    }
    return '<div class="inbox-card ' + ageClass(item.created_at) + (isNew ? ' flash' : '') + '">' +
      '<div class="inbox-head">' + batchBox + '<span class="kind">' + esc(kindLabels[item.kind] || item.kind) + '</span> ' +
      '<b>' + esc(item.title) + '</b> <span class="muted">' + shortTs(item.created_at) + ' (' + ageMinutes(item.created_at) + '분 전)</span></div>' +
      promptHtml(item.prompt) +
      '<div class="inbox-actions">' + link + goalLink + action + '</div></div>';
  }).join('');
  for (const item of data.items) seenInboxIds.add(item.source + ':' + item.id);
  const emptyRow = data.items.length ? '' : '<p class="muted">처리할 요청이 없습니다. 자동 갱신 중입니다.</p><p><a href="#/">개요 보기</a> · <a href="#/goals">목표 보기</a></p>';
  return '<section><h1>개입함 (' + esc(allTotal) + ')</h1>' +
    '<p class="muted">답하면 작업이 다시 시작됩니다. 계획 승인은 여기서 직접 검토합니다.</p>' +
    '<p class="muted">30분 지나면 주황, 2시간 지나면 빨강으로 표시합니다</p>' +
    '<div class="tabs">' + tabHtml + '</div>' +
    (data.items.some(item => (item.source === 'request' && item.kind !== 'plan_approval') || item.source === 'block')
      ? '<div><input id="batch-answer" aria-label="묶음 처리 답변" placeholder="묶음 처리 답변" size="40"> <button id="batch-apply">선택 항목 묶음 처리</button> <span id="batch-msg" class="muted" aria-live="polite"></span></div>'
      : '') +
    rows + emptyRow + '</section>';
}
function shortText(s, n) {
  const text = String(s ?? '');
  return text.length > n ? text.slice(0, n) + '…' : text;
}
function toolInputSummary(input) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['command', 'file_path', 'pattern', 'path', 'url', 'query', 'description', 'title', 'summary']) {
    if (typeof input[key] === 'string' && input[key]) return shortText(input[key], 120);
  }
  return '';
}
function contentBlocks(parsed) {
  const content = parsed && parsed.message && parsed.message.content;
  return Array.isArray(content) ? content : null;
}
function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.text === 'string') return block.text;
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    return block.content.map(b => (b && typeof b.text === 'string') ? b.text : '').filter(Boolean).join('\n');
  }
  return '';
}
function renderInline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}
function renderMarkdown(text) {
  const lines = esc(String(text ?? '')).split('\n');
  let html = '';
  let list = null;
  let table = false;
  let code = null;
  const closeList = () => { if (list) { html += '</' + list + '>'; list = null; } };
  const closeTable = () => { if (table) { html += '</tbody></table>'; table = false; } };
  for (const line of lines) {
    if (code !== null) {
      if (/^```/.test(line)) {
        html += '<pre class="code-block"><code>' + code.join('\n') + '</code></pre>';
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^```/.test(line)) { closeList(); closeTable(); code = []; continue; }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const quote = line.match(/^&gt;\s?(.*)$/);
    const isTableRow = /^\|.*\|$/.test(line.trim());
    const isTableSep = /^\|[\s:|-]+\|$/.test(line.trim());
    if (isTableSep) continue;
    if (isTableRow) {
      closeList();
      const cells = line.trim().slice(1, -1).split('|').map(c => renderInline(c.trim()));
      if (!table) { html += '<table class="md-table"><tbody>'; table = true; }
      html += '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>';
      continue;
    }
    closeTable();
    if (heading) {
      closeList();
      const level = Math.min(heading[1].length + 2, 6);
      html += '<h' + level + ' class="md-h">' + renderInline(heading[2]) + '</h' + level + '>';
    } else if (ul || ol) {
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) { closeList(); html += '<' + kind + ' class="md-list">'; list = kind; }
      html += '<li>' + renderInline((ul || ol)[1]) + '</li>';
    } else if (quote) {
      closeList();
      html += '<blockquote class="md-quote">' + renderInline(quote[1]) + '</blockquote>';
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList();
      html += '<hr class="md-hr">';
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      html += '<p class="md-p">' + renderInline(line) + '</p>';
    }
  }
  if (code !== null) html += '<pre class="code-block"><code>' + code.join('\n') + '</code></pre>';
  closeList();
  closeTable();
  return '<div class="md">' + html + '</div>';
}
function renderMessage(m) {
  const raw = m.body || m.preview || '';
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
  const rawDetails = '<details class="raw"><summary>원문</summary><pre>' + esc(raw) + '</pre></details>';
  if (!parsed || typeof parsed !== 'object') {
    return '<div class="chat-row"><div class="bubble agent">' + renderMarkdown(raw) + rawDetails + '</div></div>';
  }
  if (parsed.type === 'system' && parsed.subtype === 'init') {
    return '<div class="chat-divider">세션 시작 · ' + esc(parsed.model || '-') + '</div>';
  }
  if (parsed.type === 'result') {
    const secs = parsed.duration_ms ? Math.round(parsed.duration_ms / 1000) + '초' : '-';
    const cost = typeof parsed.total_cost_usd === 'number' ? fmtMoney(parsed.total_cost_usd) : '-';
    return '<div class="chat-divider">결과 ' + esc(parsed.subtype || '') + ' · ' + secs +
      ' · 턴 ' + esc(parsed.num_turns ?? '-') + ' · ' + cost + '</div>' +
      (parsed.result ? '<div class="chat-row"><div class="bubble agent">' + esc(shortText(parsed.result, 3000)) + rawDetails + '</div></div>' : '');
  }
  const blocks = contentBlocks(parsed);
  if (blocks) {
    return blocks.map(block => {
      if (!block || typeof block !== 'object') return '';
      if (block.type === 'text' && block.text) {
        return '<div class="chat-row"><div class="bubble agent">' + esc(block.text) + rawDetails + '</div></div>';
      }
      if (block.type === 'thinking') {
        return '<div class="chat-row"><details class="bubble thinking"><summary>생각 과정</summary><pre>' +
          esc(block.thinking || '') + '</pre>' + rawDetails + '</details></div>';
      }
      if (block.type === 'tool_use') {
        const summary = toolInputSummary(block.input);
        return '<div class="chat-row"><details class="bubble tool"><summary><span class="kind">도구</span> <b>' +
          esc(block.name || '') + '</b>' + (summary ? ' <code>' + esc(summary) + '</code>' : '') +
          '</summary><pre>' + esc(JSON.stringify(block.input ?? {}, null, 2)) + '</pre>' + rawDetails + '</details></div>';
      }
      if (block.type === 'tool_result') {
        const text = blockText(block);
        return '<div class="chat-row right"><details class="bubble tool-result' + (block.is_error ? ' error' : '') +
          '"><summary>도구 결과' + (block.is_error ? ' (오류)' : '') + ' · ' + text.length + '자</summary><pre>' +
          esc(shortText(text, 6000)) + '</pre>' + rawDetails + '</details></div>';
      }
      return '<div class="chat-row"><div class="bubble agent">' + esc(shortText(JSON.stringify(block), 500)) + rawDetails + '</div></div>';
    }).join('');
  }
  if (typeof parsed.text === 'string') {
    return '<div class="chat-row"><div class="bubble agent">' + esc(parsed.text) + rawDetails + '</div></div>';
  }
  return '<div class="chat-divider">' + esc(m.type) + (m.subtype ? '/' + esc(m.subtype) : '') + rawDetails + '</div>';
}
function terminalText(message) {
  try {
    const parsed = typeof message === 'string' ? JSON.parse(message) : message;
    const content = parsed?.message?.content;
    if (Array.isArray(content)) {
      return content.map((block) => {
        if (block.type === 'text') return block.text;
        if (block.type === 'tool_use') return '$ ' + block.name + ' ' + JSON.stringify(block.input).slice(0, 200);
        if (block.type === 'tool_result') return String(block.content ?? '').slice(0, 500);
        return '';
      }).filter(Boolean).join('\n');
    }
    if (parsed?.result) return String(parsed.result);
    return '';
  } catch {
    return '';
  }
}
function runHtml(run, messages) {
  const r = run.run;
  const rows = messages.messages.map(m => renderMessage(m) + '<div><button data-feedback="' + esc(m.seq) + '">이 항목에 피드백</button></div>').join('');
  const terminal = messages.messages.map((m) => terminalText(m.body ?? m)).filter(Boolean).join('\n');
  return '<section><h1>run ' + esc(r.id) + ' — ' + esc(r.role) + '</h1>' +
    '<p class="muted">목표 ' + esc(r.goal_title) + ' · 계정 ' + esc(r.account_name) + ' · 공장 ' + esc(r.factory_id) +
    ' · 모델 ' + esc(r.model ?? '기본값') +
    ' · 비용 ' + fmtMoney(r.cost_usd) + ' (' + esc(r.cost_source) + ') · 원문 ' + esc(r.transcript_state) +
    ' · 메시지 ' + esc(r.stored_messages) + '개</p>' +
    (r.prompt ? '<div class="chat-row right"><div class="bubble user"><span class="kind">지시</span><div>' + esc(r.prompt) + '</div></div></div>' : '') +
    '<details class="terminal-box"' + (r.ended_at ? '' : ' open') + '><summary>터미널</summary><pre class="terminal">' + esc(terminal || (r.ended_at ? '' : '실행 중…')) + '</pre></details>' +
    (rows || '<p class="muted">' + (r.ended_at ? '저장된 메시지가 없습니다.' : '실행 중입니다. 메시지가 도착하는 대로 여기에 쌓입니다.') + '</p>') +
    '</section>';
}
function accountsHtml(accounts) {
  const rows = accounts.map(a =>
    '<tr><td>' + esc(a.display_name) + '</td><td>' + esc(a.email) + '</td><td>' + esc(a.org_name) + '</td><td>' + esc(a.subscription_type) + '</td><td>' + esc(a.limit_status) + '</td><td>' + expiryCell(a.login_expires_at, a.login_expires_in_days) + '</td><td>' + esc(a.runs) + '</td><td>' + fmtMoney(a.cost_usd) + '</td></tr>').join('');
  return '<section><h1>계정</h1><table><tr><th>이름</th><th>이메일</th><th>조직</th><th>구독</th><th>한도</th><th>로그인 만료</th><th>run</th><th>비용</th></tr>' + rows + '</table></section>';
}
function kanbanHtml(data, opts) {
  const o = opts || {};
  const q = (o.q || '').trim().toLowerCase();
  const repos = [...new Set(data.columns.flatMap(c => c.goals.map(g => g.repo_name)).filter(Boolean))].sort();
  const matches = g => (o.showArchived || !g.archived) && (!o.repo || g.repo_name === o.repo) &&
    (!q || ('#' + g.id + ' ' + g.title + ' ' + g.repo_name + ' ' + statusLabel(g.status)).toLowerCase().includes(q));
  const visible = data.columns.map(c => ({ col: c, goals: c.goals.filter(matches) }));
  const total = visible.reduce((n, v) => n + v.goals.length, 0);
  const active = visible.filter(v => v.col.key !== 'closed').reduce((n, v) => n + v.goals.length, 0);
  const approval = (visible.find(v => v.col.key === 'approval') || { goals: [] }).goals.length;
  const cols = visible.map(({ col: c, goals }) => {
    const isDone = c.key === 'closed';
    const limit = isDone && !o.showDone ? 5 : 20;
    const shown = goals.slice(0, limit);
    const cards = shown.map(g => {
      const action = g.archived ? '<button class="unarchive-goal" data-goal="' + g.id + '">복원</button>' :
        (['done','cancelled','failed'].includes(g.status) ? '<button class="archive-goal" data-goal="' + g.id + '">보관</button>' : '');
      const foot = (g.status === 'ready_to_merge' || action) ?
        '<div class="kanban-foot">' + (g.status === 'ready_to_merge' ? '<span class="merge-badge">병합 준비</span>' : '') + action + '</div>' : '';
      return '<div class="kanban-card">' +
        '<div class="kanban-card-top"><span class="kanban-id">#' + esc(g.id) + '</span>' +
        '<span class="kanban-chip status-' + esc(g.status) + '">' + esc(statusLabel(g.status)) + (g.archived ? ' · 보관됨' : '') + '</span></div>' +
        '<a class="kanban-title" href="#/goals/' + g.id + '">' + esc(g.title) + '</a>' +
        '<span class="kanban-repo">' + esc(g.repo_name) + '</span>' +
        '<div class="kanban-meta"><span>' + esc(g.factory_id || '-') + '</span><span>우선순위 ' + esc(g.priority) + '</span><span>' + fmtMoney(g.cost_usd) + '</span></div>' +
        foot + '</div>';
    }).join('');
    return '<div class="kanban-col" data-col="' + esc(c.key) + '"><h3><span class="dot"></span>' + esc(c.label) +
      '<span class="count">' + goals.length + '</span></h3>' +
      (cards || '<p class="kanban-empty">없음</p>') +
      (goals.length > shown.length ? '<p class="kanban-more">최근 ' + shown.length + '개만 표시 · 전체 ' + goals.length + '개</p>' : '') + '</div>';
  }).join('');
  const repoOptions = '<option value="">모든 레포</option>' + repos.map(r => '<option value="' + esc(r) + '"' + (o.repo === r ? ' selected' : '') + '>' + esc(r) + '</option>').join('');
  return '<section><h1>칸반</h1><div class="kanban-filters">' +
    '<label>검색 <input id="kanban-q" aria-label="목표 검색" placeholder="제목·번호·레포" value="' + esc(o.q || '') + '"></label>' +
    '<label>레포 <select id="kanban-repo" aria-label="레포 필터">' + repoOptions + '</select></label>' +
    '<label><input type="checkbox" aria-label="종료된 목표 전체 보기" id="kanban-show-done"' + (o.showDone ? ' checked' : '') + '> 종료 전체</label>' +
    '<label><input type="checkbox" aria-label="보관된 목표 보기" id="kanban-show-archived"' + (o.showArchived ? ' checked' : '') + '> 보관됨 (' + esc(data.archived_count || 0) + ')</label>' +
    '<span class="kanban-summary">전체 <b>' + total + '</b> · 진행 중 <b>' + active + '</b> · 승인 대기 <b>' + approval + '</b></span></div>' +
    '<div class="kanban">' + cols + '</div></section>';
}
function usageHtml(u) {
  const totals = u.daily.reduce((a, d) => ({
    runs: a.runs + Number(d.runs || 0),
    cost: a.cost + Number(d.cost_usd || 0),
    tokens: a.tokens + Number(d.input_tokens || 0) + Number(d.output_tokens || 0),
  }), { runs: 0, cost: 0, tokens: 0 });
  const todayCost = u.budgets.reduce((a, b) => a + Number(b.today_cost_usd || 0), 0);
  const dailyRows = u.daily.map(d =>
    '<tr><td>' + esc(d.day) + '</td><td class="num">' + fmtNum(d.runs) + '</td><td class="num">' + fmtMoney(d.cost_usd) + '</td><td class="num">' + fmtNum(d.input_tokens) + '</td><td class="num">' + fmtNum(d.output_tokens) + '</td></tr>').join('');
  const factoryRows = u.by_factory.map(d =>
    '<tr><td>' + esc(d.factory_id) + '</td><td class="num">' + fmtNum(d.runs) + '</td><td class="num">' + fmtMoney(d.cost_usd) + '</td></tr>').join('');
  const roleRows = u.by_role.map(d =>
    '<tr><td>' + esc(d.role) + '</td><td class="num">' + fmtNum(d.runs) + '</td><td class="num">' + fmtMoney(d.cost_usd) + '</td></tr>').join('');
  const modelRows = (u.by_model || []).map(d =>
    '<tr><td>' + esc(d.model) + '</td><td class="num">' + fmtNum(d.runs) + '</td><td class="num">' + fmtMoney(d.cost_usd) + '</td><td class="num">' + fmtNum(d.input_tokens) + '</td><td class="num">' + fmtNum(d.output_tokens) + '</td></tr>').join('');
  const accountRows = u.accounts.map(a =>
    '<tr><td>' + esc(a.display_name) + '</td><td>' + esc(a.limit_status) + '</td><td>' + esc(a.limited_until) + '</td><td>' + esc(a.rate_limit_type) + '</td><td class="num">' + esc(a.rate_limit_utilization) + '</td><td>' + esc(a.rate_limit_seen_at) + '</td></tr>').join('');
  const limitRows = u.limit_events.map(e =>
    '<tr><td>' + esc(e.ts) + '</td><td>' + esc(e.kind) + '</td><td>' + esc(e.message) + '</td></tr>').join('');
  const budgetRows = u.budgets.map(b =>
    '<tr><td>' + esc(b.id) + '</td><td class="num">' + fmtMoney(b.today_cost_usd) + ' / ' + fmtMoney(b.daily_budget_usd) + '</td><td class="num">' + fmtNum(b.active_goals) + '</td></tr>').join('');
  return '<section><h1>사용량·한도</h1><div class="cards">' +
    '<div class="card"><div class="num">' + fmtMoney(todayCost) + '</div><div>오늘 비용</div><div class="muted">현지 날짜 기준</div></div>' +
    '<div class="card"><div class="num">' + fmtMoney(totals.cost) + '</div><div>전체 비용</div></div>' +
    '<div class="card"><div class="num">' + fmtNum(totals.runs) + '</div><div>전체 run</div></div>' +
    '<div class="card"><div class="num">' + fmtNum(totals.tokens) + '</div><div>전체 토큰</div><div class="muted">입력+출력</div></div></div>' +
    '<h2>일별 사용량</h2><table><tr><th>날짜</th><th class="num">run</th><th class="num">비용</th><th class="num">입력 토큰</th><th class="num">출력 토큰</th></tr>' + dailyRows + '</table>' +
    '<h2>공장별</h2><table><tr><th>공장</th><th class="num">run</th><th class="num">비용</th></tr>' + factoryRows + '</table>' +
    '<h2>역할별</h2><table><tr><th>역할</th><th class="num">run</th><th class="num">비용</th></tr>' + roleRows + '</table>' +
    '<h2>모델별</h2><table><tr><th>모델</th><th class="num">run</th><th class="num">비용</th><th class="num">입력 토큰</th><th class="num">출력 토큰</th></tr>' + (modelRows || '<tr><td colspan="5" class="muted">없음</td></tr>') + '</table>' +
    '<h2>계정 한도</h2><table><tr><th>계정</th><th>상태</th><th>제한 해제</th><th>한도 종류</th><th class="num">사용률</th><th>감지 시각</th></tr>' + accountRows + '</table>' +
    '<h2>한도 이력</h2><table><tr><th>시각</th><th>종류</th><th>내용</th></tr>' + (limitRows || '<tr><td colspan="3" class="muted">없음</td></tr>') + '</table>' +
    '<h2>공장 예산</h2><table><tr><th>공장</th><th class="num">오늘 비용 / 일일 예산</th><th class="num">실행 중 목표</th></tr>' + budgetRows + '</table></section>';
}
function activityHtml(data) {
  const rows = data.events.map(e =>
    '<tr><td>' + shortTs(e.ts) + '</td><td>' + esc(e.actor_type) + '</td><td>' + esc(e.kind) + '</td><td>' + esc(e.message) + '</td><td>' + esc(e.goal_id) + '</td><td>' + esc(e.factory_id) + '</td></tr>').join('');
  return '<section><h1>활동 기록</h1>' +
    '<label>행위자 <select id="ev-actor" aria-label="행위자 필터"><option value="">전체</option><option value="human">human</option><option value="daemon">daemon</option><option value="agent">agent</option></select></label> ' +
    '<label>종류 <input id="ev-kind" aria-label="종류 필터" size="12"></label> <button id="ev-apply">필터</button>' +
    '<table><tr><th>시각</th><th>행위자</th><th>종류</th><th>내용</th><th>목표</th><th>공장</th></tr>' + (rows || '<tr><td colspan="6" class="muted">없음</td></tr>') + '</table></section>';
}
function opsHtml(o) {
  const q = o.transcript_quota;
  const factoryRows = o.factories.map(f =>
    '<tr><td>' + esc(f.id) + '</td><td>' + esc(f.status) + '</td><td class="num">' + esc(f.active_goals) + ' / ' + esc(f.max_concurrency) + '</td><td>' + esc(f.heartbeat_at) + '</td></tr>').join('');
  const accountRows = o.accounts.map(a =>
    '<tr><td>' + esc(a.display_name) + '</td><td>' + esc(a.limit_status) + '</td><td>' + esc(a.limited_until) + '</td><td>' + expiryCell(a.login_expires_at) + '</td></tr>').join('');
  const candidates = o.cleanup_candidates || [];
  const safeCandidates = candidates.filter(c => c.safe);
  const heldCandidates = candidates.filter(c => !c.safe);
  const cleanupRow = c =>
    '<tr><td>' + esc(c.kind === 'orphan_dir' ? '기록 없는 폴더' : '목표 ' + c.goal_id + ' 작업 ' + c.task_id) + '</td><td>' + esc(c.goal_status ? statusLabel(c.goal_status) : '-') + '</td><td>' + esc(shortPath(c.path)) + '</td><td>' +
    (c.safe ? '정리 가능' : '보류: ' + esc((c.blockers || []).join(', '))) + '</td></tr>';
  const cleanupHead = '<table><tr><th>대상</th><th>목표 상태</th><th>경로</th><th>판정</th></tr>';
  const safeRows = safeCandidates.map(cleanupRow).join('');
  const heldRows = heldCandidates.map(cleanupRow).join('');
  const backupRows = o.backups.map(b =>
    '<tr><td>' + esc(b.name) + '</td><td class="num">' + esc(formatBytes(b.size_bytes)) + '</td><td>' + shortTs(b.mtime) + '</td></tr>').join('');
  return '<section><h1>운영</h1><p class="muted"><a href="#/accounts">계정</a> · <a href="#/usage">사용량</a> · <a href="#/activity">활동</a> · <a href="#/templates">템플릿</a> · <a href="#/rules">규칙·지식</a> · <a href="#/kanban">칸반</a></p><div class="cards">' +
    '<div class="card"><div class="num">' + esc(o.node_version) + '</div><div>Node 버전</div></div>' +
    '<div class="card"><div class="num">' + esc(formatBytes(o.db_size_bytes)) + '</div><div>DB 크기</div></div>' +
    '<div class="card"><div class="num">' + (q ? Math.round(q.ratio * 100) + '%' : '-') + '</div><div>원문 용량 (' + (q ? esc(formatBytes(q.usedBytes)) + ' / ' + esc(formatBytes(q.quotaBytes)) : '-') + ') · ' + (q ? esc(q.level) : '-') + '</div></div>' +
    '<div class="card"><div class="num">' + esc(o.next_backup_name) + '</div><div>다음 백업 파일명 · ' + esc(o.backup_keep_days) + '일 보관</div></div></div>' +
    '<div class="ops-actions"><button id="ops-archive">보관 대상 원문 지금 보관</button> ' +
    '<button id="ops-backup">DB 백업 지금 실행</button> ' +
    '<span id="ops-msg" class="muted" aria-live="polite"></span>' +
    '<div class="ops-danger"><label>정리 기준 <input id="purge-before" aria-label="정리 기준 날짜" placeholder="정리 기준 (예: 2026-01-01)"></label> <button id="ops-purge" class="danger">기준 이전 보관 원문 정리</button></div></div>' +
    '<h2>공장</h2><table><tr><th>id</th><th>상태</th><th class="num">실행 중/상한</th><th>하트비트</th></tr>' + factoryRows + '</table>' +
    '<h2>계정</h2><table><tr><th>이름</th><th>한도</th><th>제한 해제</th><th>로그인 만료</th></tr>' + accountRows + '</table>' +
    '<h2>백업</h2><table><tr><th>파일</th><th class="num">크기</th><th>수정</th></tr>' + (backupRows || '<tr><td colspan="3" class="muted">없음</td></tr>') + '</table>' +
    '<h2>worktree 정리 후보</h2><p class="muted">정리 가능 ' + safeCandidates.length + '개 · 보류 ' + heldCandidates.length + '개. 완료된 목표의 깨끗한 worktree만 삭제합니다.</p>' +
    '<p><button id="ops-cleanup"' + (safeCandidates.length ? '' : ' disabled') + '>정리 가능 항목 삭제 (' + safeCandidates.length + ')</button> ' +
    '<span id="cleanup-msg" class="muted" aria-live="polite"></span></p>' +
    (safeRows ? cleanupHead + safeRows + '</table>' : '<p class="muted">정리 가능한 후보가 없습니다.</p>') +
    (heldRows ? '<details><summary>보류 ' + heldCandidates.length + '개 보기</summary>' + cleanupHead + heldRows + '</table></details>' : '') +
    '</section>';
}
function templatesHtml(data, repos) {
  const rows = data.templates.map(tp =>
    '<tr><td>' + esc(tp.title) + '</td><td>' + esc(tp.body) + '</td><td>' + esc(tp.repo_name) + '</td><td>' + esc(tp.priority) + '</td><td>' +
    '<button data-template-use="' + tp.id + '">이 템플릿으로 등록</button> <button data-template-del="' + tp.id + '" class="danger">삭제</button></td></tr>').join('');
  const repoOptions = repos.map(r => '<option value="' + r.id + '">' + esc(r.name) + '</option>').join('');
  return '<section><h1>목표 템플릿</h1>' +
    '<h2>예시 목표</h2><p class="muted">README 한 줄 수정 — M1 검증에 쓴 예시 목표입니다. README.md 마지막 줄에 한 줄을 추가합니다.</p>' +
    '<button class="primary" id="t-example">예시 목표로 등록</button> <span id="t-example-msg" class="muted" aria-live="polite"></span>' +
    '<h2>템플릿 만들기</h2>' +
    '<label>제목 <input id="t-title" aria-label="템플릿 제목" placeholder="제목" size="30"></label> <label>레포 <select id="t-repo" aria-label="템플릿 레포">' + repoOptions + '</select></label> ' +
    '<label>우선순위 <input id="t-priority" aria-label="템플릿 우선순위" type="number" value="0" style="width:70px"></label><br>' +
    '<label>본문 <textarea id="t-body" aria-label="템플릿 본문" rows="3" cols="80" placeholder="본문"></textarea></label><br>' +
    '<button class="primary" id="t-create">템플릿 만들기</button> <span id="t-msg" class="muted" aria-live="polite"></span>' +
    '<h2>템플릿 목록</h2><table><tr><th>제목</th><th>본문</th><th>레포</th><th>우선순위</th><th></th></tr>' + (rows || '<tr><td colspan="5" class="muted">없음</td></tr>') + '</table></section>';
}
function rulesHtml(rules, knowledge, repos) {
  const ruleRows = rules.map(r =>
    '<tr><td><input data-rule-topic="' + r.id + '" aria-label="규칙 주제" value="' + esc(r.topic_pattern) + '" size="20"></td>' +
    '<td><input data-rule-answer="' + r.id + '" aria-label="규칙 답변" value="' + esc(r.answer) + '" size="30"></td>' +
    '<td>' + esc(r.scope) + '</td><td>' + (r.enabled ? '켜짐' : '꺼짐') + '</td>' +
    '<td><button data-rule-save="' + r.id + '">저장</button> <button data-rule="' + r.id + '" data-enabled="' + (r.enabled ? 'false' : 'true') + '">' + (r.enabled ? '끄기' : '켜기') + '</button></td></tr>').join('');
  const repoOptions = repos.map(r => '<option value="' + r.id + '">' + esc(r.name) + '</option>').join('');
  const knowRows = knowledge.map(k =>
    '<tr><td>' + esc(k.title) + '</td><td>' + esc(k.body) + '</td><td>' + esc(k.scope) + '</td><td>' + esc(k.status) + '</td><td>' +
    (k.status === 'proposed' ? '<input data-know-title="' + k.id + '" aria-label="knowledge 제목" value="' + esc(k.title) + '" size="20"> <button data-know-save="' + k.id + '">수정</button> <button data-knowledge="' + k.id + '" data-kact="approve">승인</button> <button data-knowledge="' + k.id + '" data-kact="retire">폐기</button>' : '') + '</td></tr>').join('');
  return '<section><h1>규칙·지식</h1><h2>규칙</h2>' +
    '<label>주제 패턴 <input id="r-topic" aria-label="규칙 주제 패턴" placeholder="주제 패턴" size="20"></label> <label>답변 <input id="r-answer" aria-label="규칙 답변" placeholder="답변" size="30"></label> ' +
    '<label>범위 <select id="r-scope" aria-label="규칙 범위"><option value="global">global</option><option value="repo">repo</option></select></label> ' +
    '<label>레포 <select id="r-repo" aria-label="규칙 레포">' + repoOptions + '</select></label> <button class="primary" id="r-create">규칙 만들기</button> <span id="r-msg" class="muted" aria-live="polite"></span>' +
    '<table><tr><th>주제</th><th>답변</th><th>범위</th><th>상태</th><th></th></tr>' + (ruleRows || '<tr><td colspan="5" class="muted">규칙이 없습니다. 위에서 만들 수 있습니다.</td></tr>') + '</table>' +
    '<h2>knowledge</h2><table><tr><th>제목</th><th>내용</th><th>범위</th><th>상태</th><th></th></tr>' + (knowRows || '<tr><td colspan="5" class="muted">없음</td></tr>') + '</table></section>';
}
const MODEL_ROLES = [
  { role: 'planner', label: '계획', key: 'model_planner' },
  { role: 'implement', label: '구현', key: 'model_implement' },
  { role: 'fix', label: '수정', key: 'model_fix' },
  { role: 'review', label: '검토', key: 'model_review' },
  { role: 'verify', label: '검증', key: 'model_verify' },
];
const MODEL_PROFILE_DESCRIPTIONS = {
  balanced: '추천. 품질과 비용의 균형',
  quality: '가장 정확하고 가장 비쌈',
  savings: '구현을 Haiku로, 가장 많이 절약. 구현 품질 위험 있음',
  custom: '역할별로 직접 선택',
};
const SETTING_LABELS = {
  transcript_quota_gb: { label: '기록 보관 용량', unit: 'GB', desc: 'run 원문 기록을 보관할 최대 용량입니다.' },
  block_batch_minutes: { label: '막힘 묶음 간격', unit: '분', desc: '막힘 요청을 묶어서 처리하는 간격입니다.' },
  factory2_enabled: { label: '공장 2 사용', unit: '', desc: '켜면 두 번째 공장도 목표를 실행합니다.', toggle: true },
  daemon_poll_ms: { label: '데몬 확인 간격', unit: 'ms', desc: '데몬이 새 일을 확인하는 간격입니다.' },
  max_parallel: { label: '동시 실행 상한', unit: '개', desc: '한 번에 동시에 실행하는 작업 수의 상한입니다. (1–8)' },
  global_rules: { label: '글로벌 규칙', unit: '', desc: '모든 목표에 적용되는 규칙입니다. 한 줄에 하나씩 적으세요. 계획과 리뷰 프롬프트에 들어갑니다.', textarea: true },
  rule_master_auto_resolve: { label: '마스터 자동 해결', unit: '', desc: '막힌 일을 사람에게 묻기 전에 마스터가 먼저 판단합니다.', toggle: true },
  rule_report_no_pr: { label: '보고서 PR 금지', unit: '', desc: '보고서·계획서 목표는 PR 없이 보고서로 끝냅니다.', toggle: true },
  rule_max_fix_rounds: { label: '리뷰 수정 상한', unit: '회', desc: '리뷰 지적을 자동으로 고치는 최대 횟수입니다.' },
  rule_agent_add_steps: { label: '에이전트 단계 추가', unit: '', desc: '필요하면 검증·보안 단계를 에이전트가 판단해 추가합니다.', toggle: true },
  provider_planner: { label: '계획 제공자', unit: '', desc: '이 역할을 실행할 AI 서비스입니다. 마스터가 허용 범위 안에서 목적에 맞게 고를 수 있습니다. Gemini는 계획과 리뷰를 제출할 수 없어 Claude가 대신합니다.', options: [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini']] },
  provider_implement: { label: '구현 제공자', unit: '', desc: '이 역할을 실행할 AI 서비스입니다. 마스터가 허용 범위 안에서 목적에 맞게 고를 수 있습니다.', options: [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini']] },
  provider_fix: { label: '수정 제공자', unit: '', desc: '이 역할을 실행할 AI 서비스입니다. 마스터가 허용 범위 안에서 목적에 맞게 고를 수 있습니다.', options: [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini']] },
  provider_review: { label: '리뷰 제공자', unit: '', desc: '이 역할을 실행할 AI 서비스입니다. 마스터가 허용 범위 안에서 목적에 맞게 고를 수 있습니다. Gemini는 계획과 리뷰를 제출할 수 없어 Claude가 대신합니다.', options: [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini']] },
  provider_verify: { label: '검증 제공자', unit: '', desc: '이 역할을 실행할 AI 서비스입니다. 마스터가 허용 범위 안에서 목적에 맞게 고를 수 있습니다.', options: [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini']] },
  provider_master: { label: '마스터 제공자', unit: '', desc: '이 역할을 실행할 AI 서비스입니다. 마스터가 허용 범위 안에서 목적에 맞게 고를 수 있습니다. Gemini는 계획과 리뷰를 제출할 수 없어 Claude가 대신합니다.', options: [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini']] },
  model_strengths: { label: '모델 강점', unit: '', desc: '모델별 강점을 한 줄에 하나씩 적으세요. 마스터가 작업에 맞는 모델을 고를 때 참고합니다.', textarea: true },
  other_input_usd_per_mtok: { label: '다른 제공자 입력 단가', unit: '$/100만 토큰', desc: 'Codex, Gemini, Antigravity는 비용을 알려주지 않아 이 단가로 추정해 예산에 넣습니다. 정액 구독만 쓰면 0으로 두세요.' },
  other_output_usd_per_mtok: { label: '다른 제공자 출력 단가', unit: '$/100만 토큰', desc: '출력 토큰 추정 단가입니다.' },
  rule_gate_mode: { label: '게이트 모드', unit: '', desc: '강제: 계획을 승인해야 실행합니다. 관찰: 바로 실행하고 승인이 필요했던 계획을 기록합니다. 끔: 승인 없이 바로 실행합니다.', options: [['enforce', '강제'], ['observe', '관찰'], ['off', '끔']] },
};
function settingsHtml(settings, rules, repos, operators) {
  const ruleRows = rules.map(r =>
    '<tr><td>' + esc(r.topic_pattern) + '</td><td>' + esc(r.answer) + '</td><td>' + (r.enabled ? '켜짐' : '꺼짐') + '</td><td><button data-rule="' + r.id + '" data-enabled="' + (r.enabled ? 'false' : 'true') + '">' + (r.enabled ? '끄기' : '켜기') + '</button></td></tr>').join('');
  const repoRows = repos.map(r =>
    '<tr><td>' + esc(r.name) + '</td><td>' + esc(r.default_branch) + '</td><td>' + esc(r.owner_factory_id) + '</td><td>' + (r.enabled ? '켜짐' : '꺼짐') + '</td><td class="muted" title="' + esc(r.local_path || '') + '">' + esc(shortPath(r.local_path)) + '</td></tr>').join('');
  const opRoleLabels = { owner: '소유자', viewer: '보기 전용' };
  const opRows = operators.map(o =>
    '<tr><td>' + esc(o.display_name) + '</td><td>' + esc(o.login) + '</td><td>' + esc(opRoleLabels[o.role] || o.role) + '</td><td>' + (o.disabled_at ? shortTs(o.disabled_at) : '<span class="muted">-</span>') + '</td><td>' + tokenExpiryCell(o.token_expires_in_days) + '</td></tr>').join('');
  const storedKeys = new Set(settings.stored_keys || []);
  const modelKeys = new Set(MODEL_ROLES.map((r) => r.key));
  const settingRows = Object.entries(settings.settings).filter(([k]) => !modelKeys.has(k) && k !== 'global_rules' && k !== 'model_strengths' && !k.startsWith('provider_')).map(([k, v]) => {
    const meta = SETTING_LABELS[k] || { label: k, unit: '', desc: '' };
    const secondsHint = k === 'daemon_poll_ms' && Number.isFinite(Number(v))
      ? ' <span class="muted">약 ' + esc(Math.round(Number(v) / 100) / 10) + '초</span>' : '';
    const valueCell = meta.options
      ? '<select data-setting-key="' + esc(k) + '" aria-label="' + esc(meta.label) + '">' + meta.options.map(([val, label]) => '<option value="' + esc(val) + '"' + (String(v) === val ? ' selected' : '') + '>' + esc(label) + '</option>').join('') + '</select>'
      : meta.textarea
      ? '<textarea data-setting-key="' + esc(k) + '" aria-label="' + esc(meta.label) + '" rows="6" cols="60">' + esc(v) + '</textarea>'
      : meta.toggle
      ? '<select data-setting-key="' + esc(k) + '" aria-label="' + esc(meta.label) + '">' +
        '<option value="1"' + (String(v) === '1' ? ' selected' : '') + '>켜짐</option>' +
        '<option value="0"' + (String(v) === '1' ? '' : ' selected') + '>꺼짐</option></select>'
      : '<input data-setting-key="' + esc(k) + '" aria-label="' + esc(meta.label) + '" value="' + esc(v) + '" size="12">' +
        (meta.unit ? ' <span class="muted">' + esc(meta.unit) + '</span>' : '') + secondsHint;
    return '<tr><td><b>' + esc(meta.label) + '</b>' +
      (meta.desc ? '<div class="muted">' + esc(meta.desc) + '</div>' : '') +
      '<div class="muted">' + esc(k) + '</div></td><td>' + valueCell + '</td>' +
      '<td>' + (storedKeys.has(k) ? '' : '<span class="muted">기본값</span>') + '</td>' +
      '<td><button data-setting-save="' + esc(k) + '">저장</button></td></tr>';
  }).join('');
  const profile = settings.model_profile || 'balanced';
  const profileOptions = ['balanced', 'quality', 'savings', 'custom'].map((p) =>
    '<label><input type="radio" name="model-profile" value="' + p + '" data-profile="' + p + '" aria-label="프로파일 ' + p + '"' + (profile === p ? ' checked' : '') + '> ' + p + ' — ' + MODEL_PROFILE_DESCRIPTIONS[p] + '</label><br>').join('');
  const roleSelects = MODEL_ROLES.map((r) => {
    const value = settings.settings[r.key] || 'sonnet';
    const options = ['opus', 'sonnet', 'haiku'].map((m) => '<option value="' + m + '"' + (value === m ? ' selected' : '') + '>' + m + '</option>').join('');
    return '<label>' + r.label + ' <select data-model-role="' + r.role + '" aria-label="' + r.label + ' 모델">' + options + '</select></label> ';
  }).join('');
  const modelSection = '<h2>모델 프로파일</h2><p>현재 프로파일: <strong>' + esc(profile) + '</strong> <span class="muted">(다섯 역할이 프리셋과 정확히 일치하지 않으면 custom입니다. 회고는 항상 haiku입니다.)</span></p>' +
    profileOptions + '<p>' + roleSelects + '</p><p><span id="model-msg" class="muted" aria-live="polite"></span></p>';
  const globalRulesSection = '<h2>글로벌 규칙</h2><p class="muted">모든 목표에 적용됩니다. 한 줄에 하나씩 적으세요. 계획과 리뷰 판단에 들어갑니다.</p>' +
    '<textarea data-setting-key="global_rules" aria-label="글로벌 규칙" rows="8" cols="80" style="width:100%">' + esc(settings.settings.global_rules || '') + '</textarea>' +
    '<p><button class="primary" data-setting-save="global_rules">규칙 저장</button> <span class="muted">저장하면 다음 계획부터 적용됩니다.</span></p>';
  const providerRows = (settings.providers || []).map((p) =>
    '<tr><td><strong>' + esc(p.label) + '</strong></td><td>' + (p.installed ? '설치됨 · ' + esc(p.version || '') + (p.logged_in === true ? ' · 로그인됨' : p.logged_in === false ? ' · 로그인 안 됨' : ' · 로그인 확인 불가') : '설치 안 됨') + '</td>' +
    '<td>' + (p.installed && p.logged_in === true
      ? '<span class="muted">사용 가능</span>'
      : '<button data-provider-login="' + esc(p.id) + '">로그인</button> <span class="muted" data-provider-msg="' + esc(p.id) + '"></span>') + '</td></tr>').join('');
  const providerSection = '<h2>AI 제공자</h2><p class="muted">연결된 제공자 중에서 마스터가 작업 목적에 맞게 판단해 사용합니다. 아래 지침으로 기준을 정할 수 있습니다.</p>' +
    '<table><tr><th>제공자</th><th>상태</th><th></th></tr>' + providerRows + '</table>' +
    '<p class="muted">제공자 사용 지침 (한 줄에 하나씩)</p>' +
    '<textarea data-setting-key="model_strengths" aria-label="제공자 사용 지침" rows="5" cols="80" style="width:100%" placeholder="예: 큰 코드베이스 리뷰는 Gemini, 빠른 수정은 Codex">' + esc(settings.settings.model_strengths || '') + '</textarea>' +
    '<p><button class="primary" data-setting-save="model_strengths">지침 저장</button></p>';
  return '<section><h1>설정</h1>' + providerSection + globalRulesSection + modelSection +
    '<h2>기타 설정</h2><table><tr><th>설정</th><th>값</th><th></th><th></th></tr>' + (settingRows || '<tr><td colspan="4" class="muted">설정이 없습니다.</td></tr>') + '</table>' +
    '<h2>규칙 (켜기/끄기만)</h2><table><tr><th>주제</th><th>답변</th><th>상태</th><th></th></tr>' + (ruleRows || '<tr><td colspan="4" class="muted">규칙이 없습니다. 규칙 화면에서 만들 수 있습니다.</td></tr>') + '</table>' +
    '<h2>레포</h2><table><tr><th>이름</th><th>기본 브랜치</th><th>담당 공장</th><th>상태</th><th>로컬 경로</th></tr>' + (repoRows || '<tr><td colspan="5" class="muted">레포가 없습니다. 아래에서 만들거나 가져오세요.</td></tr>') + '</table>' +
    '<p><label>레포 이름 <input id="repo-name" aria-label="레포 이름" placeholder="owner/name 또는 이름" size="26"></label> ' +
    '<label>공개 범위 <select id="repo-visibility" aria-label="공개 범위"><option value="private">private</option><option value="public">public</option></select></label> ' +
    '<button id="repo-create">새 레포 만들기</button> <button id="repo-clone">기존 레포 가져오기</button> ' +
    '<span id="repo-msg" class="muted" aria-live="polite"></span></p>' +
    '<h2>운영자</h2><table><tr><th>이름</th><th>login</th><th>역할</th><th>비활성 시각</th><th>토큰 만료</th></tr>' + (opRows || '<tr><td colspan="5" class="muted">운영자가 없습니다.</td></tr>') + '</table></section>';
}
let lastHash = null;
async function render() {
  const hash = location.hash.slice(2) || '';
  const samePage = hash === lastHash;
  lastHash = hash;
  const scrollY = samePage ? window.scrollY : 0;
  const parts = hash.split('?')[0].split('/');
  try {
    if (parts[0] === 'goals' && parts[1]) {
      const d = await api('/api/goals/' + parts[1]);
      app.innerHTML = goalDetailHtml(d);
      const applyTab = (label) => {
        document.querySelectorAll('[data-tab]').forEach(el => { el.hidden = el.dataset.tab !== label; });
        document.querySelectorAll('[data-goal-tab]').forEach(el => el.classList.toggle('active', el.dataset.goalTab === label));
      };
      document.querySelectorAll('[data-goal-tab]').forEach(el => { el.onclick = () => applyTab(el.dataset.goalTab); });
      applyTab('작업');
      if (scrollY) window.scrollTo(0, scrollY);
      const loadRuns = async () => {
        const el = document.getElementById('runs');
        if (!el) return;
        try {
          const runs = await api('/api/goals/' + parts[1] + '/runs');
          const heading = document.getElementById('runs-heading');
          if (heading) heading.textContent = 'run (' + runs.runs.length + ')';
          const resultLabels = { success: '성공', error: '오류', interrupted: '중단', error_max_budget_usd: '예산 도달' };
          const transcriptLabels = { live: '기록 중', hot: '최근 기록', archived: '보관됨', missing: '기록 없음' };
          el.innerHTML = runs.runs.map(r =>
            '<div><a href="#/runs/' + r.id + '">run ' + r.id + ' ' + esc(roleLabel[r.role] || r.role) + '</a> ' + esc(resultLabels[r.result_subtype] || r.result_subtype || '') + ' ' + fmtMoney(r.cost_usd) + ' ' + esc(transcriptLabels[r.transcript_state] || r.transcript_state || '') + '</div>').join('') || '<p class="muted">run이 없습니다.</p>';
        } catch (e) {
          el.innerHTML = '<p>run 목록을 불러오지 못했습니다. ' + esc(e.message) + '</p><button data-retry-runs>다시 시도</button>';
          const btn = el.querySelector('[data-retry-runs]');
          if (btn) btn.onclick = loadRuns;
        }
      };
      const loadEvents = async () => {
        const el = document.getElementById('events');
        if (!el) return;
        try {
          const events = await api('/api/goals/' + parts[1] + '/events');
          const heading = document.getElementById('events-heading');
          if (heading) heading.textContent = '이벤트 (' + events.events.length + ')';
          const actorLabels = { human: '사람', daemon: '데몬', agent: '에이전트' };
          el.innerHTML = events.events.map(e =>
            '<div>' + shortTs(e.ts) + ' ' + esc(actorLabels[e.actor_type] || e.actor_type) + ' · ' + esc(e.message) + ' <span class="muted">' + esc(e.kind) + '</span></div>').join('') || '<p class="muted">이벤트가 없습니다.</p>';
        } catch (e) {
          el.innerHTML = '<p>이벤트를 불러오지 못했습니다. ' + esc(e.message) + '</p><button data-retry-events>다시 시도</button>';
          const btn = el.querySelector('[data-retry-events]');
          if (btn) btn.onclick = loadEvents;
        }
      };
      loadRuns();
      loadEvents();
      const prPromise = api('/api/goals/' + parts[1] + '/pr');
      const diffPromise = api('/api/goals/' + parts[1] + '/diff');
      try {
        const pr = await prPromise;
        const prEl = document.getElementById('pr-card');
        if (prEl) {
          prEl.innerHTML = (pr.merge_ready ? '<span class="merge-badge">병합 준비</span> ' : '') +
            (pr.pr ? '<a href="' + esc(pr.pr.ref) + '" target="_blank" rel="noreferrer">' + esc(pr.pr.ref) + '</a> ' : '<span class="muted">PR 없음</span>') +
            (pr.branch ? '<span class="muted">브랜치 ' + esc(pr.branch.ref) + '</span> ' : '') +
            (pr.commit ? '<span class="muted">커밋 ' + esc(pr.commit.ref) + '</span> ' : '') +
            '<span class="muted">· CI 상태는 GitHub에서 확인</span>';
        }
      } catch (e) {
        const prEl = document.getElementById('pr-card');
        if (prEl) prEl.textContent = 'PR 정보를 불러오지 못했습니다.';
      }
      try {
        const diff = await diffPromise;
        const diffEl = document.getElementById('diff-view');
        if (diffEl) {
          if (diff.source === 'git' && diff.files && diff.files.length) {
            diffEl.innerHTML = '<pre class="muted">' + esc(diff.stat || '') + '</pre>' + diff.files.map(f =>
              '<details class="diff-file" data-diff-details="' + esc(f.file) + '"><summary><b>' + esc(f.file) + '</b> <span class="muted">' +
              (f.binary ? '바이너리' : '+' + esc(f.additions ?? 0) + ' -' + esc(f.deletions ?? 0)) +
              (f.renamed_from ? ' · ' + esc(f.renamed_from) + '에서 이름 변경' : '') + '</span></summary>' +
              '<pre class="diff-patch" data-diff-patch="' + esc(f.file) + '">펼치면 불러옵니다…</pre>' +
              '<div class="diff-comment"><input aria-label="diff 코멘트" placeholder="이 파일에 코멘트" data-diff-file="' + esc(f.file) + '"><button data-diff-comment="' + esc(f.file) + '">마스터에게 보내기</button></div>' +
              '</details>').join('');
            diffEl.querySelectorAll('[data-diff-details]').forEach(details => {
              details.addEventListener('toggle', async () => {
                if (!details.open || details.dataset.loaded) return;
                details.dataset.loaded = '1';
                const file = details.getAttribute('data-diff-details');
                const patchEl = details.querySelector('[data-diff-patch]');
                try {
                  const one = await api('/api/goals/' + parts[1] + '/diff/file?file=' + encodeURIComponent(file));
                  patchEl.innerHTML = one.patch.split('\n').map((line, idx) => {
                    const cls = line.startsWith('+') && !line.startsWith('+++') ? 'diff-add' : (line.startsWith('-') && !line.startsWith('---') ? 'diff-del' : '');
                    return '<span class="' + cls + '" data-diff-line="' + (idx + 1) + '" title="눌러서 이 줄에 코멘트">' + esc(line) + '</span>';
                  }).join('\n');
                  patchEl.querySelectorAll('[data-diff-line]').forEach(span => {
                    span.addEventListener('click', () => {
                      const input = details.querySelector('input[data-diff-file]');
                      if (input) { input.value = '[줄 ' + span.dataset.diffLine + '] '; input.focus(); }
                    });
                  }); + (one.truncated ? '\n<span class="muted">… 길어서 잘렸습니다 (' + esc(one.total_chars) + '자). 전체는 GitHub에서 확인하세요.</span>' : '');
                } catch (e) {
                  patchEl.textContent = '이 파일 diff를 불러오지 못했습니다.';
                  delete details.dataset.loaded;
                }
              });
            });
            diffEl.querySelectorAll('[data-diff-comment]').forEach(btn => {
              btn.addEventListener('click', async () => {
                const file = btn.getAttribute('data-diff-comment');
                const input = diffEl.querySelector('input[data-diff-file="' + CSS.escape(file) + '"]');
                const text = input ? input.value.trim() : '';
                if (!text) return;
                await api('/api/goals/' + parts[1] + '/comments', { method: 'POST', body: { body: '[diff 코멘트] ' + file + ': ' + text } });
                if (input) input.value = '';
                btn.textContent = '보냈습니다';
                const commentsEl = document.getElementById('comments');
                if (commentsEl) {
                  const row = document.createElement('div');
                  row.className = 'chat-row right';
                  row.innerHTML = '<div class="bubble user"><span class="kind">나</span>' +
                    esc('[diff 코멘트] ' + file + ': ' + text) +
                    '<div class="muted">마스터 답변 대기 중. 수정이 필요하면 마스터가 수정 작업을 만듭니다.</div></div>';
                  commentsEl.appendChild(row);
                }
              });
            });
          } else {
            diffEl.innerHTML = diff.available
              ? diff.entries.map(en => '<div><b>' + esc(en.file) + '</b> <span class="muted">' + esc(en.tool) + '</span><pre>- ' + esc(en.oldText) + '\n+ ' + esc(en.newText) + '</pre></div>').join('')
              : '<p class="muted">diff가 없습니다.</p>';
          }
        }
      } catch (e) {
        const diffEl = document.getElementById('diff-view');
        if (diffEl) diffEl.textContent = 'diff를 불러오지 못했습니다.';
      }
      const loadAttachments = async () => {
        const el = document.getElementById('attachments');
        if (!el) return;
        let atts;
        try {
          atts = await api('/api/goals/' + parts[1] + '/attachments');
        } catch (e) {
          el.innerHTML = '<p>첨부를 불러오지 못했습니다. ' + esc(e.message) + '</p><button data-retry-atts>다시 시도</button>';
          const btn = el.querySelector('[data-retry-atts]');
          if (btn) btn.onclick = loadAttachments;
          return;
        }
        el.innerHTML = atts.attachments.map(a =>
          '<div>' + esc(a.name) + ' (' + esc(formatBytes(a.size_bytes)) + ') <button data-att-dl="' + a.id + '">받기</button> <button data-att-del="' + a.id + '" class="danger">삭제</button></div>').join('') || '<p class="muted">첨부 없음</p>';
        el.querySelectorAll('[data-att-dl]').forEach(btn => {
          btn.onclick = async () => {
            const att = await api('/api/goals/' + parts[1] + '/attachments/' + btn.getAttribute('data-att-dl'));
            const bytes = Uint8Array.from(atob(att.content_base64), c => c.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([bytes]));
            const link = document.createElement('a');
            link.href = url;
            link.download = att.name;
            link.click();
            URL.revokeObjectURL(url);
          };
        });
        el.querySelectorAll('[data-att-del]').forEach(btn => {
          btn.onclick = async () => {
            await api('/api/goals/' + parts[1] + '/attachments/' + btn.getAttribute('data-att-del'), { method: 'DELETE' });
            loadAttachments();
          };
        });
      };
      loadAttachments();
      document.getElementById('att-upload').onclick = async () => {
        const input = document.getElementById('att-file');
        const file = input.files && input.files[0];
        if (!file) { document.getElementById('att-msg').textContent = '파일을 선택하세요.'; return; }
        const buf = await file.arrayBuffer();
        const base64 = btoa(String.fromCharCode.apply(null, Array.from(new Uint8Array(buf))));
        try {
          await api('/api/goals/' + parts[1] + '/attachments', { method: 'POST', body: JSON.stringify({ name: file.name, content_base64: base64 }) });
          document.getElementById('att-msg').textContent = '올렸습니다.';
          loadAttachments();
        } catch (e) { document.getElementById('att-msg').textContent = e.message; }
      };
      app.querySelectorAll('[data-override]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/decisions/' + btn.getAttribute('data-override') + '/override', { method: 'POST', body: JSON.stringify({ verdict: btn.getAttribute('data-verdict') }) });
          render();
        };
      });
      const commentSend = document.getElementById('comment-send');
      if (commentSend) {
        commentSend.onclick = async () => {
          const input = document.getElementById('comment-input');
          const text = input ? input.value.trim() : '';
          if (!text) return;
          await api('/api/goals/' + parts[1] + '/comments', { method: 'POST', body: JSON.stringify({ body: text }) });
          render();
        };
      }
      const budgetSave = document.getElementById('goal-budget-save');
      if (budgetSave) {
        budgetSave.onclick = async () => {
          const value = document.getElementById('goal-budget').value;
          try {
            await api('/api/goals/' + parts[1], { method: 'PATCH', body: JSON.stringify({ budget_usd: value === '' ? null : Number(value) }) });
            document.getElementById('ctl-msg').textContent = '예산을 저장했습니다. 멈춘 목표는 다시 시작하세요.';
          } catch (e) {
            document.getElementById('ctl-msg').textContent = e.message;
          }
        };
      }
      app.querySelectorAll('[data-control]').forEach(btn => {
        btn.onclick = async () => {
          if (btn.disabled) return;
          btn.disabled = true;
          btn.textContent = '수행 중…';
          app.querySelectorAll('[data-control]').forEach(b => { b.disabled = true; });
          const action = btn.getAttribute('data-control');
          const payload = (action === 'resume' || action === 'retry') ? { resume_to: btn.getAttribute('data-resume-to') } : undefined;
          try {
            await api('/api/goals/' + parts[1] + '/controls', { method: 'POST', body: JSON.stringify({ action, payload }) });
            document.getElementById('ctl-msg').textContent = '제어 요청을 기록했습니다. 데몬이 적용합니다.';
            render();
          } catch (e) {
            document.getElementById('ctl-msg').textContent = e.message;
          }
        };
      });
    } else if (parts[0] === 'goals') {
      const repos = await api('/api/repos');
      const params = new URLSearchParams(location.search);
      const status = params.get('status') || '';
      const factory = params.get('factory') || '';
      const q = '/api/goals' + ((status || factory) ? ('?status=' + encodeURIComponent(status) + '&factory=' + encodeURIComponent(factory)) : '');
      const data = await api(q);
      app.innerHTML = goalsHtml(data.goals, { repos: repos.repos });
      document.getElementById('g-example').onclick = () => {
        document.getElementById('g-title').value = 'README 한 줄 수정';
        document.getElementById('g-body').value = 'README.md 마지막 줄에 한 줄을 추가한다';
      };
      const repoSelect = document.getElementById('g-repo');
      repoSelect.onchange = () => {
        document.getElementById('g-repo-new').hidden = repoSelect.value !== 'new' && repoSelect.value !== 'clone';
      };
      document.getElementById('g-create').onclick = async () => {
        try {
          let repoId = Number(repoSelect.value);
          if (repoSelect.value === 'new' || repoSelect.value === 'clone') {
            document.getElementById('g-msg').textContent = repoSelect.value === 'new' ? '레포 생성·클론 중…' : '레포 클론 중…';
            const repo = await api('/api/repos', { method: 'POST', body: JSON.stringify({
              name: document.getElementById('g-repo-name').value,
              mode: repoSelect.value === 'new' ? 'create' : 'clone',
              visibility: document.getElementById('g-repo-visibility').value
            }) });
            repoId = repo.repo_id;
          }
          const body = {
            title: document.getElementById('g-title').value,
            body: document.getElementById('g-body').value,
            repo_id: repoId,
            priority: Number(document.getElementById('g-priority').value),
            budget_usd: document.getElementById('g-budget').value ? Number(document.getElementById('g-budget').value) : null
          };
          const created = await api('/api/goals', { method: 'POST', body: JSON.stringify(body) });
          location.hash = '#/goals/' + created.goal_id;
        } catch (e) {
          document.getElementById('g-msg').textContent = e.message;
        }
      };
      document.getElementById('f-apply').onclick = () => {
        const s = document.getElementById('f-status').value;
        const f = document.getElementById('f-factory').value;
        location.search = '?status=' + encodeURIComponent(s) + '&factory=' + encodeURIComponent(f);
        render();
      };
    } else if (parts[0] === 'plans' && parts[1]) {
      const p = await api('/api/plans/' + parts[1]);
      app.innerHTML = planHtml(p);
      const save = document.getElementById('plan-save');
      if (save) {
        save.onclick = async () => {
          try {
            const tasks = [];
            for (const input of app.querySelectorAll('[data-task-title]')) {
              const key = input.getAttribute('data-task-title');
              const verify = app.querySelector('[data-task-verify="' + key + '"]');
              tasks.push({ key, title: input.value, contract: { verify_cmd: verify ? verify.value : undefined } });
            }
            const decisions = [];
            for (const input of app.querySelectorAll('[data-decision-choice]')) {
              decisions.push({ topic: input.getAttribute('data-decision-choice'), choice: input.value });
            }
            await api('/api/plans/' + parts[1], { method: 'PATCH', body: JSON.stringify({ summary: document.getElementById('plan-summary').value, tasks, decisions }) });
            render();
          } catch (e) {
            document.getElementById('plan-msg').textContent = e.message;
          }
        };
      }
      const approve = document.getElementById('plan-approve');
      if (approve) {
        let approveArmed = false;
        approve.onclick = async () => {
          if (!approveArmed) {
            approveArmed = true;
            approve.textContent = '정말 승인할까요? 다시 눌러 확인';
            return;
          }
          try {
            await api('/api/plans/' + parts[1] + '/approve', { method: 'POST', body: JSON.stringify({}) });
            render();
          } catch (e) {
            approveArmed = false;
            approve.textContent = '승인';
            document.getElementById('plan-msg').textContent = e.message;
          }
        };
        document.getElementById('plan-reject').onclick = async () => {
          try {
            const note = document.getElementById('reject-note').value;
            await api('/api/plans/' + parts[1] + '/reject', { method: 'POST', body: JSON.stringify({ note }) });
            render();
          } catch (e) {
            document.getElementById('plan-msg').textContent = e.message;
          }
        };
      }
    } else if (parts[0] === 'inbox') {
      const params = new URLSearchParams(hash.split('?')[1] || '');
      const kind = params.get('kind') || '';
      const data = await api('/api/inbox' + (kind ? ('?kind=' + encodeURIComponent(kind)) : ''));
      app.innerHTML = inboxHtml(data, kind);
      app.querySelectorAll('[data-override]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/decisions/' + btn.getAttribute('data-override') + '/override', { method: 'POST', body: JSON.stringify({ verdict: btn.getAttribute('data-verdict') }) });
          render();
        };
      });
      app.querySelectorAll('[data-kind]').forEach(btn => {
        btn.onclick = () => {
          location.hash = '#/inbox' + (btn.getAttribute('data-kind') ? ('?kind=' + encodeURIComponent(btn.getAttribute('data-kind'))) : '');
          render();
        };
      });
      const batchBtn = document.getElementById('batch-apply');
      if (batchBtn) {
        batchBtn.onclick = async () => {
          const answer = document.getElementById('batch-answer').value;
          const items = [];
          for (const box of app.querySelectorAll('[data-batch-id]')) {
            if (!box.checked) continue;
            const source = box.getAttribute('data-batch-source');
            const kind = box.getAttribute('data-batch-kind');
            if (source === 'request') {
              items.push({ source, id: Number(box.getAttribute('data-batch-id')), action: 'answer', answer });
            } else if (source === 'block') {
              items.push({ source, id: Number(box.getAttribute('data-batch-id')), action: 'resolve', answer });
            } else if (source === 'knowledge') {
              items.push({ source, id: Number(box.getAttribute('data-batch-id')), action: 'approve' });
            }
          }
          if (!items.length) { document.getElementById('batch-msg').textContent = '선택한 항목이 없습니다.'; return; }
          if (!answer && items.some(i => i.source !== 'knowledge')) { document.getElementById('batch-msg').textContent = '답변을 입력하세요.'; return; }
          try {
            const r = await api('/api/inbox/batch', { method: 'POST', body: JSON.stringify({ items }) });
            const done = r.results.filter(x => x.ok).length;
            document.getElementById('batch-msg').textContent = '처리 완료: ' + done + '/' + r.results.length;
            render();
          } catch (e) { document.getElementById('batch-msg').textContent = e.message; }
        };
      }
      app.querySelectorAll('[data-answer]').forEach(btn => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-answer');
          const fixed = btn.getAttribute('data-answer-text');
          const input = app.querySelector('[data-answer-for="' + id + '"]');
          const answer = fixed || (input && input.value ? input.value : '다시 시작');
          if (!answer) return;
          await api('/api/requests/' + id + '/answer', { method: 'POST', body: JSON.stringify({ answer }) });
          render();
        };
      });
      app.querySelectorAll('[data-block]').forEach(btn => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-block');
          const input = app.querySelector('[data-answer-for="' + id + '"]');
          const answer = input ? input.value : '';
          if (!answer) return;
          await api('/api/blocks/' + id + '/resolve', { method: 'POST', body: JSON.stringify({ answer }) });
          render();
        };
      });
      app.querySelectorAll('[data-knowledge]').forEach(btn => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-knowledge');
          const action = btn.getAttribute('data-kact');
          await api('/api/knowledge/' + id + '/' + action, { method: 'POST', body: JSON.stringify({}) });
          render();
        };
      });
    } else if (parts[0] === 'runs' && parts[1]) {
      const run = await api('/api/runs/' + parts[1]);
      const messages = await api('/api/runs/' + parts[1] + '/messages');
      app.innerHTML = runHtml(run, messages);
      document.querySelectorAll('[data-feedback]').forEach(btn => {
        btn.onclick = async () => {
          const text = prompt('이 항목에 대한 피드백을 적어주세요. 마스터가 읽고 다음 판단에 반영합니다.');
          if (!text) return;
          await api('/api/goals/' + run.run.goal_id + '/comments', { method: 'POST', body: JSON.stringify({ body: '[run ' + run.run.id + ' 항목 ' + btn.dataset.feedback + ' 피드백] ' + text }) });
          btn.textContent = '피드백 보냄';
          btn.disabled = true;
        };
      });
      requestAnimationFrame(() => window.scrollTo(0, document.body.scrollHeight));
    } else if (parts[0] === 'accounts') {
      const data = await api('/api/accounts');
      app.innerHTML = accountsHtml(data.accounts);
    } else if (parts[0] === 'settings') {
      const settings = await api('/api/settings');
      const rules = await api('/api/rules');
      const repos = await api('/api/repos');
      const operators = await api('/api/operators');
      app.innerHTML = settingsHtml(settings, rules.rules, repos.repos, operators.operators);
      const addRepo = async (mode) => {
        const msg = document.getElementById('repo-msg');
        try {
          msg.textContent = mode === 'create' ? '레포 생성·클론 중…' : '레포 클론 중…';
          await api('/api/repos', { method: 'POST', body: JSON.stringify({
            name: document.getElementById('repo-name').value,
            mode,
            visibility: document.getElementById('repo-visibility').value
          }) });
          render();
        } catch (e) {
          msg.textContent = e.message;
        }
      };
      document.getElementById('repo-create').onclick = () => addRepo('create');
      document.getElementById('repo-clone').onclick = () => addRepo('clone');
      app.querySelectorAll('[data-provider-login]').forEach(btn => {
        btn.onclick = () => {
          const id = btn.getAttribute('data-provider-login');
          const provider = (settings.providers || []).find((p) => p.id === id);
          const msg = app.querySelector('[data-provider-msg="' + id + '"]');
          if (provider && msg) {
            msg.innerHTML = (provider.installed ? '' : '먼저 터미널에서 설치하세요: <code>' + esc(provider.install_command) + '</code> ') + '터미널에서 로그인하세요: <code>' + esc(provider.login_command) + '</code> 완료 후 새로고침하면 상태가 바뀝니다.';
          }
        };
      });
      app.querySelectorAll('[data-setting-save]').forEach(btn => {
        btn.onclick = async () => {
          const key = btn.getAttribute('data-setting-save');
          const input = app.querySelector('[data-setting-key="' + key + '"]');
          if (!input) return;
          await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ settings: { [key]: input.value } }) });
          render();
        };
      });
      app.querySelectorAll('[data-profile]').forEach(radio => {
        radio.onchange = async () => {
          const profile = radio.getAttribute('data-profile');
          if (profile === 'custom') {
            const msg = document.getElementById('model-msg');
            if (msg) msg.textContent = '역할별로 선택하세요. 역할 하나를 바꾸면 custom이 됩니다.';
            return;
          }
          const preset = (settings.model_presets || {})[profile];
          if (!preset) return;
          const body = { settings: {} };
          for (const r of MODEL_ROLES) body.settings[r.key] = preset[r.role];
          try {
            await api('/api/settings', { method: 'PATCH', body: JSON.stringify(body) });
            render();
          } catch (e) {
            modelMsg = e.message;
            render();
          }
        };
      });
      app.querySelectorAll('[data-model-role]').forEach(sel => {
        sel.onchange = async () => {
          const entry = MODEL_ROLES.find((r) => r.role === sel.getAttribute('data-model-role'));
          if (!entry) return;
          try {
            await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ settings: { [entry.key]: sel.value } }) });
            render();
          } catch (e) {
            modelMsg = e.message;
            render();
          }
        };
      });
      const modelMsgEl = document.getElementById('model-msg');
      if (modelMsgEl && modelMsg) { modelMsgEl.textContent = modelMsg; modelMsg = ''; }
      app.querySelectorAll('[data-rule]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/rules/' + btn.getAttribute('data-rule'), { method: 'PATCH', body: JSON.stringify({ enabled: btn.getAttribute('data-enabled') === 'true' }) });
          render();
        };
      });
    } else if (parts[0] === 'kanban') {
      const data = await api('/api/kanban');
      const params = new URLSearchParams(location.hash.split('?')[1] || '');
      const opts = { q: params.get('q') || '', repo: params.get('repo') || '', showDone: params.get('done') === '1', showArchived: params.get('archived') === '1' };
      app.innerHTML = kanbanHtml(data, opts);
      const applyFilter = () => {
        const next = new URLSearchParams();
        const q = document.getElementById('kanban-q').value.trim();
        const repo = document.getElementById('kanban-repo').value;
        if (q) next.set('q', q);
        if (repo) next.set('repo', repo);
        if (document.getElementById('kanban-show-done').checked) next.set('done', '1');
        if (document.getElementById('kanban-show-archived').checked) next.set('archived', '1');
        const hash = '#/kanban' + (next.toString() ? '?' + next.toString() : '');
        if (location.hash === hash) render(); else location.hash = hash;
      };
      document.querySelectorAll('.archive-goal, .unarchive-goal').forEach(btn => { btn.onclick = async () => { btn.disabled = true; await api('/api/goals/' + btn.dataset.goal, { method: 'PATCH', body: JSON.stringify({ archived: btn.classList.contains('archive-goal') }) }); render(); }; });
      for (const id of ['kanban-q', 'kanban-repo', 'kanban-show-done', 'kanban-show-archived']) {
        const el = document.getElementById(id);
        if (el) el.onchange = applyFilter;
      }
    } else if (parts[0] === 'usage') {
      const data = await api('/api/usage');
      app.innerHTML = usageHtml(data);
    } else if (parts[0] === 'activity') {
      const params = new URLSearchParams(location.search);
      const actor = params.get('actor_type') || '';
      const kind = params.get('kind') || '';
      const q = '/api/events?limit=100' + (actor ? ('&actor_type=' + encodeURIComponent(actor)) : '') + (kind ? ('&kind=' + encodeURIComponent(kind)) : '');
      const data = await api(q);
      app.innerHTML = activityHtml(data);
      const actorSel = document.getElementById('ev-actor');
      if (actorSel) actorSel.value = actor;
      const kindInput = document.getElementById('ev-kind');
      if (kindInput) kindInput.value = kind;
      document.getElementById('ev-apply').onclick = () => {
        const a = document.getElementById('ev-actor').value;
        const k = document.getElementById('ev-kind').value;
        location.search = '?actor_type=' + encodeURIComponent(a) + '&kind=' + encodeURIComponent(k);
        render();
      };
    } else if (parts[0] === 'ops') {
      const data = await api('/api/ops');
      app.innerHTML = opsHtml(data);
      const cleanupBtn = document.getElementById('ops-cleanup');
      if (cleanupBtn) cleanupBtn.onclick = async () => {
        try {
          const r = await api('/api/ops/cleanup', { method: 'POST', body: JSON.stringify({}) });
          document.getElementById('cleanup-msg').textContent = '삭제 완료: ' + r.deleted + '건, 보류 ' + r.skipped + '건';
          render();
        } catch (e) { document.getElementById('cleanup-msg').textContent = e.message; }
      };
      document.getElementById('ops-archive').onclick = async () => {
        try {
          const r = await api('/api/ops/archive', { method: 'POST', body: JSON.stringify({}) });
          document.getElementById('ops-msg').textContent = '보관 완료: ' + r.archived.length + '건, 건너뜀 ' + r.skipped + '건';
          render();
        } catch (e) { document.getElementById('ops-msg').textContent = e.message; }
      };
      document.getElementById('ops-backup').onclick = async () => {
        try {
          const r = await api('/api/ops/backup', { method: 'POST', body: JSON.stringify({}) });
          document.getElementById('ops-msg').textContent = '백업 완료: ' + r.path;
          render();
        } catch (e) { document.getElementById('ops-msg').textContent = e.message; }
      };
      document.getElementById('ops-purge').onclick = async () => {
        const before = document.getElementById('purge-before').value;
        if (!before) { document.getElementById('ops-msg').textContent = '정리 기준 날짜를 입력하세요.'; return; }
        try {
          const r = await api('/api/transcripts/purge', { method: 'POST', body: JSON.stringify({ before }) });
          document.getElementById('ops-msg').textContent = '정리 완료: ' + r.purged + '건';
          render();
        } catch (e) { document.getElementById('ops-msg').textContent = e.message; }
      };
    } else if (parts[0] === 'templates') {
      const data = await api('/api/templates');
      const repos = await api('/api/repos');
      app.innerHTML = templatesHtml(data, repos.repos);
      document.getElementById('t-example').onclick = async () => {
        const firstRepo = repos.repos[0];
        if (!firstRepo) { document.getElementById('t-example-msg').textContent = '레포가 없습니다. 먼저 레포를 등록하세요.'; return; }
        try {
          const created = await api('/api/goals', { method: 'POST', body: JSON.stringify({ title: 'README 한 줄 수정', body: 'README.md 마지막 줄에 한 줄을 추가한다', repo_id: firstRepo.id, priority: 0, budget_usd: null }) });
          location.hash = '#/goals/' + created.goal_id;
        } catch (e) {
          document.getElementById('t-example-msg').textContent = e.message;
        }
      };
      document.getElementById('t-create').onclick = async () => {
        try {
          await api('/api/templates', { method: 'POST', body: JSON.stringify({
            title: document.getElementById('t-title').value,
            body: document.getElementById('t-body').value,
            repo_id: Number(document.getElementById('t-repo').value),
            priority: Number(document.getElementById('t-priority').value),
          }) });
          render();
        } catch (e) { document.getElementById('t-msg').textContent = e.message; }
      };
      app.querySelectorAll('[data-template-use]').forEach(btn => {
        btn.onclick = async () => {
          try {
            const r = await api('/api/templates/' + btn.getAttribute('data-template-use') + '/use', { method: 'POST', body: JSON.stringify({}) });
            location.hash = '#/goals/' + r.goal_id;
          } catch (e) { document.getElementById('t-msg').textContent = e.message; }
        };
      });
      app.querySelectorAll('[data-template-del]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/templates/' + btn.getAttribute('data-template-del'), { method: 'DELETE' });
          render();
        };
      });
    } else if (parts[0] === 'rules') {
      const rules = await api('/api/rules');
      const knowledge = await api('/api/knowledge');
      const repos = await api('/api/repos');
      app.innerHTML = rulesHtml(rules.rules, knowledge.knowledge, repos.repos);
      document.getElementById('r-create').onclick = async () => {
        try {
          await api('/api/rules', { method: 'POST', body: JSON.stringify({
            topic_pattern: document.getElementById('r-topic').value,
            answer: document.getElementById('r-answer').value,
            scope: document.getElementById('r-scope').value,
            repo_id: document.getElementById('r-scope').value === 'repo' ? Number(document.getElementById('r-repo').value) : null,
          }) });
          render();
        } catch (e) { document.getElementById('r-msg').textContent = e.message; }
      };
      app.querySelectorAll('[data-rule]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/rules/' + btn.getAttribute('data-rule'), { method: 'PATCH', body: JSON.stringify({ enabled: btn.getAttribute('data-enabled') === 'true' }) });
          render();
        };
      });
      app.querySelectorAll('[data-rule-save]').forEach(btn => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-rule-save');
          await api('/api/rules/' + id, { method: 'PATCH', body: JSON.stringify({
            topic_pattern: app.querySelector('[data-rule-topic="' + id + '"]').value,
            answer: app.querySelector('[data-rule-answer="' + id + '"]').value,
          }) });
          render();
        };
      });
      app.querySelectorAll('[data-know-save]').forEach(btn => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-know-save');
          await api('/api/knowledge/' + id, { method: 'PATCH', body: JSON.stringify({
            title: app.querySelector('[data-know-title="' + id + '"]').value,
          }) });
          render();
        };
      });
      app.querySelectorAll('[data-knowledge]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/knowledge/' + btn.getAttribute('data-knowledge') + '/' + btn.getAttribute('data-kact'), { method: 'POST', body: JSON.stringify({}) });
          render();
        };
      });
    } else {
      const o = await api('/api/overview');
      app.innerHTML = overviewHtml(o);
      document.querySelectorAll('[data-goal-select]').forEach(card => {
        card.addEventListener('click', async (event) => {
          event.preventDefault();
          const id = card.dataset.goalSelect;
          const d = await api('/api/goals/' + id);
          const center = document.querySelector('.cockpit > div:nth-child(2)');
          if (!center) return;
          const msgs = (d.messages || []).slice(-5).map(m => '<div class="muted">' + esc(m.author) + ': ' + esc(shortText(m.body, 160)) + '</div>').join('');
          center.innerHTML = '<section><h2>' + esc(d.goal.title) + '</h2><p><span class="kind status-' + esc(d.goal.status) + '">' + esc(statusLabel(d.goal.status)) + '</span> <span class="muted">작업 ' + d.tasks.filter(x => x.status === 'done').length + '/' + d.tasks.length + ' · 비용 ' + fmtMoney(d.cost_usd) + '</span></p>' + msgs + '<p><a href="#/goals/' + id + '">상세 열기</a></p><input aria-label="피드백" id="cockpit-feedback" placeholder="마스터에게 피드백"> <button id="cockpit-send">보내기</button></section>';
          document.getElementById('cockpit-send').onclick = async () => {
            const text = document.getElementById('cockpit-feedback').value.trim();
            if (!text) return;
            await api('/api/goals/' + id + '/comments', { method: 'POST', body: JSON.stringify({ body: text }) });
            document.getElementById('cockpit-feedback').value = '';
          };
        });
      });
      const updateBtn = document.getElementById('update-btn');
      if (updateBtn) updateBtn.onclick = async () => {
        updateBtn.disabled = true;
        updateBtn.textContent = '업데이트 중…';
        try {
          await api('/api/update', { method: 'POST', body: '{}' });
          document.getElementById('update-msg').textContent = '업데이트를 시작했습니다. 잠시 후 새로고침하세요.';
        } catch (e) {
          document.getElementById('update-msg').textContent = e.message;
          updateBtn.disabled = false;
          updateBtn.textContent = '업데이트';
        }
      };
      document.getElementById('transcript-search-btn')?.addEventListener('click', async () => {
        const q = document.getElementById('transcript-search')?.value.trim();
        const el = document.getElementById('transcript-results');
        if (!q || !el) return;
        const data = await api('/api/search?q=' + encodeURIComponent(q));
        el.innerHTML = data.results.length
          ? data.results.map(r => '<div><a href="#/runs/' + r.run_id + '">run ' + r.run_id + '</a> ' + esc(r.goal_title) + ' <span class="muted">' + esc(r.preview || '') + '</span></div>').join('')
          : '<p class="muted">결과가 없습니다.</p>';
      });
    }
    if (!loggedIn) {
      app.innerHTML += loginForm();
      wireLogin();
    }
  } catch (e) {
    app.innerHTML = '<section aria-live="polite"><h1>오류</h1><p>' + esc(e.message) + '</p><button class="primary" id="err-retry">다시 시도</button></section>' + (loggedIn ? '' : loginForm());
    const retryBtn = document.getElementById('err-retry');
    if (retryBtn) retryBtn.onclick = render;
    if (!loggedIn) wireLogin();
  }
}
function startStream() {
  try {
    const source = new EventSource('/api/stream?after=0');
    source.addEventListener('attention', (event) => {
      try {
        attention = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      badge.textContent = String(attention.total);
      badge.classList.toggle('zero', attention.total === 0);
      badge.classList.toggle('hot', attention.total > 0);
      const navInbox = document.getElementById('nav-inbox');
      if (navInbox) navInbox.classList.toggle('attention', attention.total > 0);
      document.title = attention.total > 0 ? '(' + attention.total + ') AI factory' : 'AI factory';
      drawFaviconDot();
    });
    let renderTimer = null;
    source.addEventListener('event', () => {
      if (document.hidden || inputHasFocus()) return;
      if (renderTimer) return;
      renderTimer = setTimeout(() => {
        renderTimer = null;
        if (!document.hidden && !inputHasFocus()) render();
      }, 1500);
    });
  } catch (e) {
    return;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    backgroundAt = Date.now();
  } else if (backgroundAt !== null) {
    backgroundAt = null;
    refreshAttention();
    if (!inputHasFocus()) render();
  }
});
window.addEventListener('hashchange', render);
async function init() {
  try {
    const status = await api('/api/auth/status');
    if (status.logged_in) {
      loggedIn = true;
      loginState.textContent = '운영자: ' + esc(status.login);
    }
  } catch (e) {
    loggedIn = false;
  }
  setInterval(refreshAttention, 15000);
  refreshAttention();
  render();
  startStream();
}
init();

