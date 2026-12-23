const app = document.getElementById('app');
const badge = document.getElementById('inbox-badge');
const loginState = document.getElementById('login-state');
let attention = { total: 0 };
let loggedIn = false;
let modelMsg = '';
let seenInboxIds = new Set();
let backgroundAt = null;

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function cookie(name) {
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return '';
}
function daysUntil(value) {
  if (!value) return null;
  const t = Date.parse(String(value).includes('T') ? value : String(value).replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return null;
  return Math.floor((t - Date.now()) / 86400000);
}
function expiryCell(value, days) {
  const d = days === undefined || days === null ? daysUntil(value) : days;
  const text = esc(value);
  if (d === null) return text;
  if (d < 0) return '<span class="expiry-warn">' + text + ' (만료됨)</span>';
  if (d < 7) return '<span class="expiry-warn">' + text + ' (' + d + '일 남음)</span>';
  return text + ' (' + d + '일 남음)';
}
function tokenExpiryCell(days) {
  if (days === null || days === undefined) return '<span class="muted">미설정</span>';
  if (days < 0) return '<span class="expiry-warn">만료됨</span>';
  if (days < 7) return '<span class="expiry-warn">' + days + '일 남음</span>';
  return days + '일 남음';
}
function ageMinutes(createdAt) {
  const t = Date.parse(createdAt.replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 60000));
}
function ageClass(createdAt) {
  const m = ageMinutes(createdAt);
  if (m >= 120) return 'old120';
  if (m >= 30) return 'old30';
  return '';
}
const STATUS_LABELS = {
  draft: '초안', queued: '대기', planning: '계획 중', plan_review: '계획 검토', running: '실행 중',
  reviewing: '검토 중', fixing: '수정 중', waiting_human: '사람 대기', ready_to_merge: 'merge 준비',
  done: '완료', paused: '일시정지', limited: '한도', failed: '실패', cancelled: '취소',
  proposed: '제안됨', approved: '승인됨', rejected: '반려됨', superseded: '대체됨',
};
function fmtNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('ko-KR') : '-';
}
function fmtMoney(v) {
  const n = Number(v);
  return '$' + (Number.isFinite(n) ? n.toFixed(2) : '0.00');
}
function statusLabel(s) {
  return STATUS_LABELS[s] || s;
}
function formatBytes(n) {
  if (n === null || n === undefined) return '-';
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let x = v;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return (i === 0 ? String(x) : x.toFixed(x >= 100 ? 0 : 1)) + ' ' + units[i];
}
function shortTs(value) {
  if (!value) return '';
  const t = Date.parse(String(value).includes('T') ? value : String(value).replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return esc(value);
  const d = new Date(t);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return '<span title="' + esc(value) + '">' + d.getFullYear() + '-' + mm + '-' + dd + ' ' + hh + ':' + mi + '</span>';
}
function messageText(m) {
  const raw = m.body || m.preview || '';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed);
      if (keys.length === 1 && keys[0] === 'text' && typeof parsed.text === 'string') return parsed.text;
    }
  } catch (e) {
    return raw;
  }
  return raw;
}
function inputHasFocus() {
  if (app.querySelector('.issue-list')) return true;
  const active = document.activeElement;
  return !!active && app.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
}
async function api(path, options) {
  const opts = options || {};
  opts.headers = opts.headers || {};
  if (opts.body !== undefined) opts.headers['Content-Type'] = 'application/json';
  const csrf = cookie('factory_csrf');
  if (csrf && (opts.method === 'POST' || opts.method === 'PATCH' || opts.method === 'DELETE')) opts.headers['x-csrf-token'] = csrf;
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
function drawFaviconDot() {
  const canvas = document.createElement('canvas');
  canvas.width = 32; canvas.height = 32;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#222';
  ctx.fillRect(0, 0, 32, 32);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText('F', 8, 24);
  if (attention.total > 0) {
    ctx.fillStyle = '#c0392b';
    ctx.beginPath();
    ctx.arc(26, 6, 7, 0, Math.PI * 2);
    ctx.fill();
  }
  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  link.href = canvas.toDataURL();
}
function showAttention() {
  for (const el of [badge, document.getElementById('inbox-badge-bottom')]) {
    if (!el) continue;
    el.textContent = String(attention.total);
    el.classList.toggle('zero', attention.total === 0);
    el.classList.toggle('hot', attention.total > 0);
  }
  const navInbox = document.getElementById('nav-inbox');
  if (navInbox) navInbox.classList.toggle('attention', attention.total > 0);
  document.title = attention.total > 0 ? '(' + attention.total + ') AI factory' : 'AI factory';
  drawFaviconDot();
}
const MENU_PAGES = ['', 'new', 'goals', 'inbox', 'kanban', 'usage', 'ops', 'settings', 'more'];
const MORE_PAGES = ['kanban', 'usage', 'ops', 'settings', 'accounts', 'activity', 'templates', 'schedules', 'rules'];
function showCurrentMenu(page) {
  for (const link of document.querySelectorAll('[data-nav]')) {
    const target = link.dataset.nav;
    const parent = page === 'plans' ? 'inbox' : page === 'runs' ? 'goals' : MENU_PAGES.includes(page) || MORE_PAGES.includes(page) ? page : '';
    const inMore = target === 'more' && MORE_PAGES.includes(parent);
    if (target === parent || inMore) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
const drafts = new Map();
const openDetails = new Set();
app.addEventListener('input', (event) => {
  const key = event.target.dataset && event.target.dataset.draft;
  if (key) drafts.set(key, event.target.type === 'checkbox' ? event.target.checked : event.target.value);
});
app.addEventListener('toggle', (event) => {
  const key = event.target.dataset && event.target.dataset.keep;
  if (!key) return;
  if (event.target.open) openDetails.add(key);
  else openDetails.delete(key);
}, true);
function restoreDrafts() {
  for (const el of app.querySelectorAll('[data-draft]')) {
    if (!drafts.has(el.dataset.draft)) continue;
    const value = drafts.get(el.dataset.draft);
    if (el.type === 'checkbox') el.checked = value;
    else if (el.tagName !== 'SELECT' || [...el.options].some((option) => option.value === value)) el.value = value;
  }
  restoreDetails(app);
}
function restoreDetails(root) {
  for (const el of root.querySelectorAll('details[data-keep]')) if (openDetails.has(el.dataset.keep)) el.open = true;
}
function clearDrafts(prefix) {
  for (const key of [...drafts.keys()]) if (key.startsWith(prefix)) drafts.delete(key);
}
async function refreshAttention() {
  try {
    attention = await api('/api/attention');
  } catch (e) {
    return;
  }
  showAttention();
}
function loginForm() {
  return '<section><h1>로그인</h1><p class="muted">대시보드 모든 화면에 로그인이 필요합니다. 운영자 토큰을 입력하세요.</p>' +
    '<p class="muted">토큰이 없으면 새로 만드세요: <code>openssl rand -hex 32</code>로 만들고 웹 서버 시작 전에 <code>FACTORY_OPERATOR_TOKEN</code>으로 export하세요. 자세한 방법은 README의 Environment variables를 참고하세요.</p>' +
    '<label>login <input id="login-id" aria-label="login" placeholder="login" value="owner"></label> ' +
    '<label>운영자 토큰 <input id="login-token" aria-label="운영자 토큰" type="password" placeholder="operator token"></label> ' +
    '<button class="primary" id="login-btn">로그인</button> <span id="login-msg" class="muted" aria-live="polite"></span></section>';
}
function wireLogin() {
  const btn = document.getElementById('login-btn');
  if (!btn) return;
  btn.onclick = async () => {
    const login = document.getElementById('login-id').value;
    const token = document.getElementById('login-token').value;
    try {
      const data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ login, token }) });
      loggedIn = true;
      loginState.textContent = '운영자: ' + esc(data.login);
      refreshAttention();
      startStream();
      render();
    } catch (e) {
      document.getElementById('login-msg').textContent = e.message;
    }
  };
}
function elapsedText(startedAt) {
  if (!startedAt) return '-';
  const start = new Date(String(startedAt).replace(' ', 'T') + 'Z').getTime();
  const minutes = Math.max(0, Math.floor((Date.now() - start) / 60000));
  if (minutes < 60) return minutes + '분';
  return Math.floor(minutes / 60) + '시간 ' + (minutes % 60) + '분';
}
