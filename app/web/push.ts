import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getSetting, getSettingBoolean, settingDefinition } from '../shared/settings.ts';
import { ok, fail, asRecord, reqString, humanEvent } from './helpers.ts';
import type { ApiResult } from './helpers.ts';

export const PUSH_POLL_MS = 3000;
export const PUSH_TIMEOUT_MS = 10000;
export const PUSH_MAX_ATTEMPTS = 5;
export const PUSH_GROUP_LIMIT = 2;
export const TRIAGE_GRACE_MINUTES = 10;
const PUSH_TTL_SECONDS = 24 * 60 * 60;
const VAPID_SUBJECT = 'https://github.com/nicement/ai-factory';
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];
const REQUEST_TITLES: Record<string, string> = {
  plan_approval: '계획 승인을 기다립니다',
  question: '답이 필요합니다',
  merge_ready: 'PR을 merge할 수 있습니다',
  account_mismatch: '계정을 확인해주세요',
};

export interface PushMessage {
  title: string;
  body: string;
  url: string;
  tag: string;
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushFetch = (url: string, init: RequestInit) => Promise<{ status: number }>;

interface Subscription extends PushTarget {
  id: number;
  created_at: string;
}

interface PushItem {
  key: string;
  createdAt: string;
  message: PushMessage;
}

export function encryptPush(
  payload: Buffer,
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  salt: Buffer = randomBytes(16),
  senderPrivateKey?: Buffer,
): Buffer {
  const receiverKey = Buffer.from(target.p256dh, 'base64url');
  const sender = createECDH('prime256v1');
  if (senderPrivateKey) sender.setPrivateKey(senderPrivateKey);
  else sender.generateKeys();
  const senderKey = sender.getPublicKey();
  const shared = sender.computeSecret(receiverKey);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiverKey, senderKey]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, Buffer.from(target.auth, 'base64url'), keyInfo, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const sealed = Buffer.concat([cipher.update(payload), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(4096, 0);
  header.writeUInt8(senderKey.length, 4);
  return Buffer.concat([salt, header, senderKey, sealed]);
}

export function pushKeys(db: DatabaseSync): { publicKey: string; privateKey: string } {
  const read = (): { publicKey: string; privateKey: string } | undefined =>
    db.prepare(`SELECT public_key AS publicKey, private_key AS privateKey FROM push_keys WHERE id = 1`).get() as
      | { publicKey: string; privateKey: string }
      | undefined;
  const existing = read();
  if (existing) return existing;
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x as string, 'base64url'),
    Buffer.from(jwk.y as string, 'base64url'),
  ]).toString('base64url');
  const privateKey = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  db.prepare(`INSERT OR IGNORE INTO push_keys (id, public_key, private_key) VALUES (1, ?, ?)`).run(publicKey, privateKey);
  return read() as { publicKey: string; privateKey: string };
}

export function vapidHeader(db: DatabaseSync, endpoint: string, now = Date.now()): string {
  const keys = pushKeys(db);
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: VAPID_SUBJECT,
  })}`;
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: createPrivateKey(keys.privateKey),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `vapid t=${unsigned}.${signature}, k=${keys.publicKey}`;
}

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

export async function sendPush(
  db: DatabaseSync,
  target: PushTarget,
  message: PushMessage,
  fetcher: PushFetch = fetch,
): Promise<number> {
  const response = await fetcher(target.endpoint, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    headers: {
      Authorization: vapidHeader(db, target.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(PUSH_TTL_SECONDS),
      Urgency: 'high',
    },
    body: new Uint8Array(encryptPush(Buffer.from(JSON.stringify(message)), target)),
  });
  return response.status;
}

function clip(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

export function pushItems(db: DatabaseSync): PushItem[] {
  const items: PushItem[] = [];
  const triage = getSettingBoolean(db, 'rule_master_auto_resolve', true) ? 1 : 0;
  const requests = db
    .prepare(
      `SELECT hr.id, hr.kind, hr.goal_id, hr.created_at, hr.prompt, g.title
         FROM human_requests hr LEFT JOIN goals g ON g.id = hr.goal_id
        WHERE hr.status = 'open'
          AND NOT (? = 1 AND hr.kind = 'question' AND g.status = 'waiting_human'
            AND hr.prompt NOT LIKE '%결정할 것: 고치는 방법을 적고 다시 시작할지%'
            AND hr.prompt NOT LIKE '%리뷰 수정 라운드 상한에 닿았습니다%'
            AND hr.created_at > datetime('now', ?)
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.goal_id = hr.goal_id AND e.kind = 'master_triage'
              AND e.message LIKE 'request ' || hr.id || ':%'))
        ORDER BY hr.id`,
    )
    .all(triage, `-${TRIAGE_GRACE_MINUTES} minutes`) as Array<{
    id: number;
    kind: string;
    goal_id: number | null;
    created_at: string;
    prompt: string;
    title: string | null;
  }>;
  for (const row of requests) {
    const detail = row.kind === 'question' ? `: ${row.prompt}` : '';
    items.push({
      key: `request:${row.id}`,
      createdAt: row.created_at,
      message: {
        title: REQUEST_TITLES[row.kind] ?? '할 일이 생겼습니다',
        body: clip(`${row.title ?? '목표'}${detail}`, 160),
        url: row.goal_id === null ? '/#/inbox' : `/#/goals/${row.goal_id}`,
        tag: `request-${row.id}`,
      },
    });
  }
  const blocks = db
    .prepare(
      `SELECT b.id, b.goal_id, b.created_at, b.topic, b.detail, g.title
         FROM blocks b JOIN goals g ON g.id = b.goal_id
        WHERE b.status = 'open' AND b.created_at <= datetime('now', ?) ORDER BY b.id`,
    )
    .all(`-${TRIAGE_GRACE_MINUTES} minutes`) as Array<{
    id: number;
    goal_id: number;
    created_at: string;
    topic: string;
    detail: string;
    title: string;
  }>;
  for (const row of blocks) {
    items.push({
      key: `block:${row.id}`,
      createdAt: row.created_at,
      message: {
        title: '작업이 막혔습니다',
        body: clip(`${row.title}: ${row.detail}`, 160),
        url: `/#/goals/${row.goal_id}`,
        tag: `block-${row.id}`,
      },
    });
  }
  const reports = db
    .prepare(
      `SELECT m.goal_id, MIN(m.created_at) AS created_at, g.title
         FROM goal_messages m JOIN goals g ON g.id = m.goal_id
        WHERE m.kind = 'report' AND g.status = 'done' AND m.created_at > datetime('now', '-1 day')
        GROUP BY m.goal_id`,
    )
    .all() as Array<{ goal_id: number; created_at: string; title: string }>;
  for (const row of reports) {
    items.push({
      key: `report:${row.goal_id}`,
      createdAt: row.created_at,
      message: {
        title: '보고서가 준비됐습니다',
        body: clip(row.title, 160),
        url: `/#/goals/${row.goal_id}`,
        tag: `report-${row.goal_id}`,
      },
    });
  }
  return items;
}

const DIGEST_WINDOW_MS = 6 * 60 * 60 * 1000;

export function digestItem(db: DatabaseSync, now = new Date()): PushItem | null {
  const time = getSetting(db, 'digest_time') ?? settingDefinition('digest_time')?.default ?? '';
  const [hour, minute] = time.split(':').map(Number);
  if (!time || hour === undefined || minute === undefined) return null;
  const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
  const late = now.getTime() - due.getTime();
  if (late < 0 || late > DIGEST_WINDOW_MS) return null;
  const until = due.toISOString().slice(0, 19).replace('T', ' ');
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(DISTINCT goal_id) FROM events WHERE kind = 'state' AND message LIKE '% -> done (%' AND ts > datetime(:until, '-1 day') AND ts <= :until) AS done,
              (SELECT COUNT(DISTINCT goal_id) FROM events WHERE kind = 'state' AND message LIKE '% -> failed (%' AND ts > datetime(:until, '-1 day') AND ts <= :until) AS failed,
              (SELECT COUNT(*) FROM human_requests WHERE status = 'open') + (SELECT COUNT(*) FROM blocks WHERE status = 'open') AS waiting,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE started_at > datetime(:until, '-1 day') AND started_at <= :until) AS cost`,
    )
    .get({ until }) as { done: number; failed: number; waiting: number; cost: number };
  if (row.done + row.failed + row.waiting === 0 && row.cost === 0) return null;
  const day = `${due.getFullYear()}-${due.getMonth() + 1}-${due.getDate()}`;
  return {
    key: `digest:${day}`,
    createdAt: until,
    message: {
      title: row.waiting > 0 ? `오늘 할 일 ${row.waiting}개` : '오늘 기다리는 일이 없습니다',
      body: `지난 하루: 끝난 일 ${row.done}개${row.failed ? ` · 실패 ${row.failed}개` : ''} · 비용 $${row.cost.toFixed(2)}`,
      url: '/#/',
      tag: 'digest',
    },
  };
}

function claim(db: DatabaseSync, subscriptionId: number, key: string): boolean {
  db.prepare(`INSERT OR IGNORE INTO push_deliveries (subscription_id, item_key) VALUES (?, ?)`).run(subscriptionId, key);
  const result = db
    .prepare(
      `UPDATE push_deliveries
          SET attempts = attempts + 1, next_attempt_at = datetime('now', '+' || (1 << attempts) || ' minutes')
        WHERE subscription_id = ? AND item_key = ? AND done_at IS NULL
          AND attempts < ? AND next_attempt_at <= datetime('now')`,
    )
    .run(subscriptionId, key, PUSH_MAX_ATTEMPTS);
  return Number(result.changes) > 0;
}

async function deliver(
  db: DatabaseSync,
  subscription: Subscription,
  message: PushMessage,
  fetcher: PushFetch,
): Promise<{ ok: boolean; error: string | null; gone: boolean }> {
  let error: string | null = null;
  let gone = false;
  try {
    const status = await sendPush(db, subscription, message, fetcher);
    gone = status === 404 || status === 410;
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (err) {
    error = err instanceof Error && err.name === 'TimeoutError' ? '응답 시간 초과' : '알림 서비스에 연결하지 못함';
  }
  if (gone) {
    db.prepare(`DELETE FROM push_deliveries WHERE subscription_id = ?`).run(subscription.id);
    db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).run(subscription.id);
  } else if (error === null) {
    db.prepare(`UPDATE push_subscriptions SET last_ok_at = datetime('now'), last_error = NULL WHERE id = ?`).run(subscription.id);
  } else {
    db.prepare(`UPDATE push_subscriptions SET last_error = ? WHERE id = ?`).run(error, subscription.id);
  }
  return { ok: error === null, error, gone };
}

export async function deliverPending(db: DatabaseSync, fetcher: PushFetch = fetch): Promise<number> {
  const subscriptions = db
    .prepare(
      `SELECT s.id, s.endpoint, s.p256dh, s.auth, s.created_at FROM push_subscriptions s
         JOIN operators o ON o.id = s.operator_id WHERE o.disabled_at IS NULL`,
    )
    .all() as unknown as Subscription[];
  if (subscriptions.length === 0) return 0;
  const items = pushItems(db);
  const digest = digestItem(db);
  let sent = 0;
  await Promise.all(
    subscriptions.map(async (subscription) => {
      const isDue = (item: PushItem): boolean => item.createdAt >= subscription.created_at && claim(db, subscription.id, item.key);
      const due = items.filter(isDue);
      const groups =
        due.length > PUSH_GROUP_LIMIT
          ? [{ items: due, message: { title: `할 일 ${due.length}개`, body: due.map((item) => item.message.body).join(' · ').slice(0, 200), url: '/#/inbox', tag: 'todo' } }]
          : due.map((item) => ({ items: [item], message: item.message }));
      if (digest && isDue(digest)) groups.push({ items: [digest], message: digest.message });
      for (const group of groups) {
        const result = await deliver(db, subscription, group.message, fetcher);
        if (result.gone) return;
        if (!result.ok) continue;
        sent += 1;
        for (const item of group.items) {
          db.prepare(`UPDATE push_deliveries SET done_at = datetime('now') WHERE subscription_id = ? AND item_key = ?`).run(
            subscription.id,
            item.key,
          );
        }
      }
    }),
  );
  return sent;
}

export function startPushNotifier(db: DatabaseSync, pollMs = PUSH_POLL_MS, fetcher: PushFetch = fetch): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    deliverPending(db, fetcher)
      .catch((err: unknown) => console.error(`web: push failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        busy = false;
      });
  }, pollMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function getPush(db: DatabaseSync, operatorId: number): ApiResult {
  const devices = db
    .prepare(
      `SELECT id, label, endpoint, created_at, last_ok_at, last_error FROM push_subscriptions WHERE operator_id = ? ORDER BY id`,
    )
    .all(operatorId);
  return ok({ public_key: pushKeys(db).publicKey, devices, digest_time: getSetting(db, 'digest_time') ?? settingDefinition('digest_time')?.default ?? '' });
}

export function createPushSubscription(db: DatabaseSync, body: unknown, operatorId: number): ApiResult {
  const record = asRecord(body);
  const keys = asRecord(record?.['keys']);
  const endpoint = record ? reqString(record, 'endpoint') : null;
  const p256dh = keys ? reqString(keys, 'p256dh') : null;
  const auth = keys ? reqString(keys, 'auth') : null;
  if (!endpoint || !p256dh || !auth) return fail(400, 'endpoint and keys are required');
  if (endpoint.length > 2000 || !isPushEndpoint(endpoint)) return fail(400, 'unsupported push service');
  const point = Buffer.from(p256dh, 'base64url');
  if (point.length !== 65 || point[0] !== 4 || Buffer.from(auth, 'base64url').length !== 16) return fail(400, 'invalid push keys');
  try {
    encryptPush(Buffer.from('{}'), { p256dh, auth });
  } catch {
    return fail(400, 'invalid push keys');
  }
  const label = clip((record ? reqString(record, 'label') : null) ?? '기기', 40);
  db.prepare(
    `INSERT INTO push_subscriptions (operator_id, endpoint, p256dh, auth, label) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET operator_id = excluded.operator_id, p256dh = excluded.p256dh,
       auth = excluded.auth, label = excluded.label, last_error = NULL`,
  ).run(operatorId, endpoint, p256dh, auth, label);
  const row = db.prepare(`SELECT id FROM push_subscriptions WHERE endpoint = ?`).get(endpoint) as { id: number };
  humanEvent(db, operatorId, { goalId: null, kind: 'push_subscribe', message: `notifications on: ${label}` });
  return ok({ id: row.id });
}

export function deletePushSubscription(db: DatabaseSync, id: number, operatorId: number): ApiResult {
  const row = db
    .prepare(`SELECT label FROM push_subscriptions WHERE id = ? AND operator_id = ?`)
    .get(id, operatorId) as { label: string } | undefined;
  if (!row) return fail(404, 'device not found');
  db.prepare(`DELETE FROM push_deliveries WHERE subscription_id = ?`).run(id);
  db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).run(id);
  humanEvent(db, operatorId, { goalId: null, kind: 'push_unsubscribe', message: `notifications off: ${row.label}` });
  return ok({ id });
}

export async function testPush(
  db: DatabaseSync,
  id: number,
  operatorId: number,
  fetcher: PushFetch = fetch,
): Promise<ApiResult> {
  const row = db
    .prepare(`SELECT id, endpoint, p256dh, auth, created_at FROM push_subscriptions WHERE id = ? AND operator_id = ?`)
    .get(id, operatorId) as unknown as Subscription | undefined;
  if (!row) return fail(404, 'device not found');
  const result = await deliver(
    db,
    row,
    { title: 'AI factory', body: '알림이 잘 옵니다. 할 일이 생기면 이렇게 알려드립니다.', url: '/#/inbox', tag: 'test' },
    fetcher,
  );
  if (result.gone) return fail(410, '이 기기는 등록이 풀렸습니다. 다시 켜주세요.');
  if (!result.ok) return fail(502, result.error ?? '전송 실패');
  return ok({ sent: true });
}
