import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp, testConfig, testDatabase, sql } from './helpers.ts';

// A fresh real PostgreSQL database and Rust API process for each test. The path is
// deliberately nonexistent; no SQLite fixture participates in engagement writes.
async function fixture(t: TestContext) {
  const path = join(tmpdir(), `engagement-${randomUUID()}.sqlite`);
  const config = testConfig({ databasePath: path });
  const database = testDatabase(path).PGDATABASE;
  let app = await buildApp(config);
  t.after(() => app.close());
  const exec = (query: string) => sql(database, query);
  const cookies: Record<string, string> = {};
  let seed = '';
  for (const nickname of ['alice', 'bob', 'claire', 'admin']) {
    const token = randomBytes(32).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    cookies[nickname] = `shifr_session=${token}`;
    seed += `INSERT INTO users (id,nickname,salt,password_hash,created_at,role) VALUES ('id-${nickname}','${nickname}','x','x',1,'${nickname === 'admin' ? 'admin' : 'member'}');\n`;
    seed += `INSERT INTO sessions VALUES ('${hash}','id-${nickname}',${Date.now() + 300_000});\n`;
  }
  exec(seed + `INSERT INTO messages (id,sender,recipient,target,text,time) VALUES
    (101,'id-alice',NULL,'#announcements','Notice','2026-01-03T11:42:00.000Z'),
    (102,'id-alice','id-bob','bob','Direct','2026-01-03T11:42:01.000Z'),
    (103,'id-alice',NULL,'#general','General','2026-01-03T11:42:02.000Z'),
    (104,'id-alice',NULL,'#nonexistent','No space','2026-01-03T11:42:03.000Z'),
    (105,'id-alice',NULL,'bob','Malformed legacy DM','2026-01-03T11:42:04.000Z');`);
  const request = (who: string, route: string, payload?: unknown) => app.inject({
    url: `/api/messages/${route}`, method: payload === undefined ? 'GET' : 'POST', payload,
    headers: { origin: config.origins[0]!, cookie: cookies[who] ?? '' },
  });
  return { request, exec, restart: async () => { await app.close(); app = await buildApp(config); } };
}

test('engagement: visible readers have one durable first-read time, including in read-only channels', async t => {
  const { request, restart } = await fixture(t);
  const initial = await request('bob', 'activity', { ids: [101, 103] });
  assert.equal(initial.statusCode, 200, initial.body);
  assert.deepEqual(initial.json(), { messages: [101, 103].map(id => ({ id, readCount: 0, readByMe: false, reactions: [] })) });
  const submitted = await request('bob', 'read', { ids: [103, 101, 101] });
  assert.equal(submitted.statusCode, 204, submitted.body);
  const detail = (await request('alice', '101/activity')).json();
  assert.equal(detail.readers.length, 1);
  assert.equal(detail.readers[0].nickname, 'bob');
  assert.match(detail.readers[0].readAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(detail.reactions, []);
  await restart();
  const repeats = await Promise.all(['bob', 'bob', 'alice'].map(who => request(who, 'read', { ids: [101] })));
  assert.ok(repeats.every(r => r.statusCode === 204));
  assert.deepEqual((await request('alice', '101/activity')).json(), detail, 'replays and the author do not change receipts');
  assert.deepEqual((await request('bob', 'activity', { ids: [101] })).json().messages,
    [{ id: 101, readCount: 1, readByMe: true, reactions: [] }]);
  assert.equal((await request('claire', 'activity', { ids: [101] })).json().messages[0].readByMe, false);
});

test('engagement: concurrent desired-state reactions group by emoji, identify actors, and remove only mine', async t => {
  const { request } = await fixture(t);
  const react = (who: string, emoji: string, active: boolean) => request(who, '101/reaction', { emoji, active });
  for (const r of await Promise.all([react('bob', '👍', true), react('bob', '👍', true), react('claire', '👍', true), react('alice', '🎉', true)])) {
    assert.equal(r.statusCode, 204, r.body);
  }
  const reactions = async (who: string) => (await request(who, 'activity', { ids: [101] })).json().messages[0].reactions;
  assert.deepEqual((await reactions('bob')).find((r: { emoji: string }) => r.emoji === '👍'), { emoji: '👍', count: 2, mine: true });
  assert.deepEqual((await reactions('admin')).find((r: { emoji: string }) => r.emoji === '👍'), { emoji: '👍', count: 2, mine: false });
  const detail = (await request('alice', '101/activity')).json();
  assert.deepEqual(detail.reactions.find((r: { emoji: string }) => r.emoji === '👍'), { emoji: '👍', users: [{ nickname: 'bob' }, { nickname: 'claire' }] });
  assert.deepEqual(detail.reactions.find((r: { emoji: string }) => r.emoji === '🎉'), { emoji: '🎉', users: [{ nickname: 'alice' }] });
  for (const r of await Promise.all([react('bob', '👍', false), react('bob', '👍', false), react('alice', '🎉', false)])) assert.equal(r.statusCode, 204, r.body);
  assert.deepEqual(await reactions('bob'), [{ emoji: '👍', count: 1, mine: false }]);
  assert.deepEqual((await request('claire', '101/activity')).json().reactions, [{ emoji: '👍', users: [{ nickname: 'claire' }] }]);
});

test('engagement: only DM participants and current space readers may inspect or change activity', async t => {
  const { request, exec } = await fixture(t);
  const exercise = (who: string, id: number) => Promise.all([
    request(who, `${id}/activity`), request(who, 'activity', { ids: [id] }),
    request(who, 'read', { ids: [103, id] }), request(who, `${id}/reaction`, { emoji: '👍', active: true }),
  ]);
  for (const [who, id] of [['admin', 102], ['claire', 102], ['admin', 104], ['claire', 105], ['alice', 999]] as const) {
    for (const reply of await exercise(who, id)) assert.equal(reply.statusCode, 404, reply.body);
  }
  for (const reply of await exercise('', 101)) assert.equal(reply.statusCode, 401, reply.body);
  assert.equal((await request('bob', '103/activity')).json().readers.length, 0, 'a denied batch has no partial writes');
  for (const who of ['alice', 'bob']) assert.deepEqual((await exercise(who, 102)).map(r => r.statusCode), [200, 200, 204, 204]);
  // The reader belongs to two departments. The channel is not the department's default chat.
  exec(`INSERT INTO departments VALUES ('#sales','Sales'),('#ops','Ops');
    INSERT INTO user_departments VALUES ('id-bob','#sales'),('id-bob','#ops');
    INSERT INTO rooms(channel,name,kind,department) VALUES ('#ops-news','Ops news','channel','#ops');
    INSERT INTO messages (id,sender,target,text,time) VALUES (106,'id-alice','#ops-news','News','2026-01-03T11:42:05.000Z');`);
  assert.deepEqual((await exercise('bob', 106)).map(r => r.statusCode), [200, 200, 204, 204]);
  for (const reply of await exercise('claire', 106)) assert.equal(reply.statusCode, 404, reply.body);
  exec("DELETE FROM user_departments WHERE user_id='id-bob' AND department='#ops'");
  for (const reply of await exercise('bob', 106)) assert.equal(reply.statusCode, 404, reply.body);
});

test('engagement: validate bounded batches, persisted IDs and the reaction vocabulary', async t => {
  const { request } = await fixture(t);
  for (const ids of [[], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], Array(101).fill(101)]) {
    for (const route of ['read', 'activity']) assert.equal((await request('bob', route, { ids })).statusCode, 400);
  }
  for (const payload of [{ emoji: 'not-an-emoji', active: true }, { emoji: '👍' }, { emoji: '👍', active: true, nickname: 'claire' }]) {
    assert.equal((await request('bob', '101/reaction', payload)).statusCode, 400);
  }
  assert.equal((await request('bob', '0/activity')).statusCode, 400);
  assert.equal((await request('bob', '-1/reaction', { emoji: '👍', active: false })).statusCode, 400);
  assert.equal((await request('bob', 'activity', { ids: Array(100).fill(101) })).json().messages.length, 1);
});

test('engagement: repeated activity requests are bounded by the normal HTTP quota', async t => {
  const { request } = await fixture(t);
  let limited = false;
  for (let n = 0; n <= 120; n++) {
    const reply = await request('bob', 'activity', { ids: [101] });
    if (reply.statusCode === 429) {
      assert.equal(reply.json().error, 'RATE_LIMIT'); assert.ok(Number(reply.headers['retry-after']) > 0);
      limited = true; break;
    }
    assert.equal(reply.statusCode, 200, reply.body);
  }
  assert.equal(limited, true);
});
