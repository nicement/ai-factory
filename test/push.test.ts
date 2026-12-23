import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createPublicKey, randomBytes, verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase, applyPendingMigrations } from '../app/shared/db.ts';
import { LATEST_SCHEMA_VERSION } from '../app/daemon/main.ts';
import { getSettings } from '../app/web/catalog.ts';
import {
  createPushSubscription,
  deletePushSubscription,
  deliverPending,
  encryptPush,
  getPush,
  isPushEndpoint,
  pushItems,
  pushKeys,
  testPush,
  vapidHeader,
} from '../app/web/push.ts';

function setup(): DatabaseSync {
  const db = openDatabase(':memory:');
  applyPendingMigrations(db, LATEST_SCHEMA_VERSION);
  db.exec(`INSERT INTO operators (id, display_name, login) VALUES (1, 'owner', 'owner'), (2, 'other', 'other');
    INSERT INTO claude_accounts (id, account_key, display_name) VALUES (1, 'a', 'a');
    INSERT INTO factories (id, label, expected_account_id) VALUES ('f1', 'f1', 1);
    INSERT INTO repos (id, name, default_branch, owner_factory_id) VALUES (1, 'a/b', 'main', 'f1');
    INSERT INTO goals (id, factory_id, repo_id, title, body, created_by, status) VALUES (1, 'f1', 1, '목표', '본문', 1, 'waiting_human')`);
  return db;
}

function subscription(endpoint = 'https://web.push.apple.com/abc') {
  const receiver = createECDH('prime256v1');
  return { endpoint, label: 'iPhone', keys: { p256dh: receiver.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}

const later = `datetime('now', '+1 minute')`;

test('푸시 본문 암호화가 RFC 8291 예시와 같다', () => {
  const sealed = encryptPush(
    Buffer.from('When I grow up, I want to be a watermelon'),
    {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
    Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
    Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
  );
  assert.equal(
    sealed.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  );
});

test('VAPID 서명은 저장된 공개키로 검증되고 개인키는 밖으로 나가지 않는다', () => {
  const db = setup();
  const header = vapidHeader(db, 'https://web.push.apple.com/abc');
  const token = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  assert.ok(token);
  const [head, claims, signature] = (token[1] as string).split('.') as [string, string, string];
  const raw = Buffer.from(token[2] as string, 'base64url');
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') },
  });
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).aud, 'https://web.push.apple.com');
  assert.equal(pushKeys(db).publicKey, token[2]);
  assert.doesNotMatch(JSON.stringify([getPush(db, 1), getSettings(db)]), /PRIVATE KEY/);
});

test('알려진 푸시 서비스 주소만 등록한다', () => {
  for (const url of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/x', 'https://a.notify.windows.com/x']) {
    assert.ok(isPushEndpoint(url), url);
  }
  for (const url of ['http://web.push.apple.com/x', 'https://127.0.0.1/x', 'https://push.apple.com.evil.test/x', 'https://evilpush.apple.com/x', 'https://web.push.apple.com:8443/x', 'nope']) {
    assert.equal(isPushEndpoint(url), false, url);
  }
  const db = setup();
  assert.equal(createPushSubscription(db, subscription('https://example.com/x'), 1).status, 400);
  assert.equal(createPushSubscription(db, { ...subscription(), keys: { p256dh: 'AAAA', auth: 'AAAA' } }, 1).status, 400);
  assert.equal(createPushSubscription(db, subscription(), 1).status, 200);
  assert.equal(deletePushSubscription(db, 1, 2).status, 404);
  assert.equal(deletePushSubscription(db, 1, 1).status, 200);
});

test('새 할 일은 기기마다 한 번만 알리고 켜기 전 일은 알리지 않는다', async () => {
  const db = setup();
  db.exec(`INSERT INTO human_requests (goal_id, kind, prompt, created_at) VALUES (1, 'merge_ready', '예전 일', datetime('now', '-1 hour'))`);
  createPushSubscription(db, subscription(), 1);
  const sent: string[] = [];
  const fetcher = async (url: string) => {
    sent.push(url);
    return { status: 201 };
  };
  assert.equal(await deliverPending(db, fetcher), 0);
  db.exec(`INSERT INTO human_requests (goal_id, kind, prompt, created_at) VALUES (1, 'plan_approval', '계획', ${later})`);
  await Promise.all([deliverPending(db, fetcher), deliverPending(db, fetcher)]);
  await deliverPending(db, fetcher);
  assert.equal(sent.length, 1);
  for (let i = 0; i < 4; i += 1) db.exec(`INSERT INTO human_requests (goal_id, kind, prompt, created_at) VALUES (1, 'merge_ready', '병합', ${later})`);
  await deliverPending(db, fetcher);
  assert.equal(sent.length, 2);
});

test('마스터가 먼저 볼 질문은 판단이 끝난 뒤에 알린다', () => {
  const db = setup();
  db.exec(`INSERT INTO human_requests (id, goal_id, kind, prompt) VALUES (7, 1, 'question', '물어봅니다')`);
  assert.deepEqual(pushItems(db), []);
  db.exec(`INSERT INTO events (actor_type, goal_id, kind, message) VALUES ('daemon', 1, 'master_triage', 'request 7: ask_human')`);
  const [item] = pushItems(db);
  assert.equal(item?.message.body, '목표: 물어봅니다');
  assert.equal(item?.message.url, '/#/goals/1');
});

test('전송이 실패하면 나중에 다시 보내고, 사라진 기기는 지운다', async () => {
  const db = setup();
  createPushSubscription(db, subscription(), 1);
  db.exec(`INSERT INTO human_requests (goal_id, kind, prompt, created_at) VALUES (1, 'plan_approval', '계획', ${later})`);
  let status = 500;
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return { status };
  };
  await deliverPending(db, fetcher);
  await deliverPending(db, fetcher);
  assert.equal(calls, 1);
  assert.match(JSON.stringify(getPush(db, 1)), /HTTP 500/);
  db.exec(`UPDATE push_deliveries SET next_attempt_at = datetime('now')`);
  status = 201;
  assert.equal(await deliverPending(db, fetcher), 1);
  status = 410;
  assert.equal((await testPush(db, 1, 1, fetcher)).status, 410);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions`).get() as { n: number }).n, 0);
});
