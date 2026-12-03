import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { apiBinary, buildApp, legacyDatabase, sql, testConfig, testDatabase } from './helpers.ts';

// Each fixture imports a fresh synthetic SQLite snapshot into its own disposable PostgreSQL DB.
async function fixture(t: TestContext, initializeEmpty = false, unassignedId = 'unassigned') {
  const dir = mkdtempSync(join(tmpdir(), 'shifr-resource-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.sqlite');
  const seed = legacyDatabase(path);
  seed.db.exec(`ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'member'; ALTER TABLE users ADD COLUMN department TEXT;
    CREATE TABLE departments(channel TEXT PRIMARY KEY,name TEXT);
    INSERT INTO departments VALUES('#alpha','Альфа'),('#beta','Бета'),('#gamma','Гамма');
    CREATE TABLE files(id TEXT PRIMARY KEY,owner TEXT,scope TEXT,target TEXT,name TEXT,size INTEGER,content BLOB,created_at INTEGER);`);
  const accounts = [['admin', 'admin', null], ['editor', 'moderator', '#alpha'], ['reader', 'member', '#alpha'],
    ['other', 'member', '#beta'], ['both', 'member', '#beta'], ['unassigned', 'member', null]] as const;
  const cookies: Record<string, string> = {};
  for (const [nick, role, department] of accounts) {
    const id = nick === 'unassigned' ? unassignedId : nick;
    seed.db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)').run(id, nick, 'unused', 'unused', Date.now(), role, department);
    cookies[nick] = seed.session(id, 3600_000);
  }
  for (const [id, target] of [['old-general', ''], ['old-general-tag', '#general'], ['old-announcements', '#announcements'], ['old-alpha', '#alpha'],
    ['old-beta', '#beta'], ['old-unknown', '#retired']] as const) {
    const bytes = Buffer.from(`bytes:${id}`);
    seed.db.prepare("INSERT INTO files VALUES(?,'admin','resource',?,?,?,?,?)").run(id, target, `${id}.txt`, bytes.length, bytes, 123);
  }
  seed.db.close();
  const target = testDatabase(path);
  const migrate = (legacy: string) => {
    const r = spawnSync(apiBinary, ['migrate'], { env: { ...process.env, ...target, LEGACY_SQLITE_PATH: legacy }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  if (initializeEmpty) migrate('');
  const config = testConfig({ databasePath: path });
  const app = await buildApp(config);
  t.after(() => app.close());
  const req = (actor: string, url: string, payload?: unknown) => app.inject({ url,
    method: payload === undefined ? 'GET' : 'POST', headers: { origin: config.origins[0]!, cookie: cookies[actor] ?? '' }, payload });
  return { req, database: target.PGDATABASE!, remigrate: () => migrate(path) };
}

type ResourceRequest = Awaited<ReturnType<typeof fixture>>['req'];
type Reply = Awaited<ReturnType<ResourceRequest>>;
type Versioned = { id: string; revision: number };

test('folder audience changes invalidate only its child revisions; renames preserve them', async (t: TestContext) => {
  const { req } = await fixture(t);
  const page = async () => (await req('admin', '/api/resources')).json();
  const before = await page();
  const folderId = before.items.find((i: Versioned) => i.id === 'old-general').folderId;
  const folder = before.folders.find((f: Versioned) => f.id === folderId);
  const changed = await req('admin', `/api/resources/folders/${folderId}`, {
    name: 'Restricted fixture folder', department: '#alpha', expectedRevision: folder.revision,
  });
  assert.equal(changed.statusCode, 200, changed.body);
  const renamed = await req('admin', `/api/resources/folders/${folderId}`, {
    name: 'Same audience', department: '#alpha', expectedRevision: changed.json().folder.revision,
  });
  assert.equal(renamed.statusCode, 200, renamed.body);
  const after = await page();
  assert.ok(before.items.filter((i: {folderId:string}) => i.folderId === folderId).length >= 2);
  for (const old of before.items) {
    const item = after.items.find((i: Versioned) => i.id === old.id);
    assert.equal(item.revision, old.revision + (old.folderId === folderId ? 1 : 0), old.id);
  }
  const old = before.items.find((i: Versioned) => i.id === 'old-general');
  assertStale(await req('admin', `/api/resources/items/${old.id}`, {
    folderId, title: 'Ignored stale rename', fileId: old.id,
    expectedRevision: old.revision, expectedFolderRevision: renamed.json().folder.revision,
  }));
  assert.deepEqual(await page(), after);
  assert.equal((await req('other', '/api/files/old-general')).statusCode, 404);
  assert.equal((await req('reader', '/api/files/old-general')).body, 'bytes:old-general');
});

test('imported text IDs round-trip in department roster snapshots and additions', async (t: TestContext) => {
  const imported = 'z:архив/' + 'я'.repeat(140) + '\t ';
  const { req } = await fixture(t, false, imported);
  const save = (members: string[], expectedMembers: string[]) => req('admin', '/api/admin/departments/%23alpha', {
    name: 'Alpha', members, expectedMembers,
  });
  const original = ['editor', 'reader'];
  const updated = [...original, imported];
  const saved = await save(updated, original);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().members, updated);
  assert.equal((await save(updated, original)).statusCode, 409);
  assert.equal((await save([...updated, 'not-a-stored-id'], updated)).statusCode, 400);
  assert.equal((await save(updated, ['\u0000'])).statusCode, 400);
  assert.equal((await save([...updated, 'x'.repeat(257)], updated)).statusCode, 400);
  assert.equal((await save(updated, [...updated].reverse())).statusCode, 200);
});

function assertStale(result: Reply) {
  assert.equal(result.statusCode, 409, result.body);
  assert.deepEqual(result.json(), { error: 'STALE_RESOURCE' });
}

// Hold a lock on a separate connection to this test's disposable database. Release it
// only after PostgreSQL confirms the HTTP requests are actually contending, not on a timer.
async function withTableLock<T>(database: string, lock: string, work: () => Promise<T>): Promise<T> {
  const container = process.env.SHIFR_TEST_PG;
  assert.ok(container?.startsWith('shifr-pg-test-'));
  const p = spawn('docker', ['exec', '-i', container!, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const done = once(p, 'close');
  const lines = createInterface({ input: p.stdout });
  const ready = once(lines, 'line');
  p.stdin.write(`BEGIN; SET LOCAL idle_in_transaction_session_timeout='15s'; ${lock};\n\\echo locked\n`);
  try {
    assert.equal(await Promise.race([ready.then(([line]) => line), done.then(() => 'closed')]), 'locked');
    return await work();
  } finally {
    p.stdin.end('ROLLBACK;\n');
    const [code] = await done;
    lines.close();
    assert.equal(code, 0, 'lock holder exited abnormally');
  }
}

async function waitForDbSignal(database: string, query: string, label: string) {
  const end = Date.now() + 5000;
  do {
    const result = sql(database, query);
    if (result) return result;
    await delay(10);
  } while (Date.now() < end);
  assert.fail(`timed out waiting for ${label}`);
}

function waitForLock(database: string, event: 'relation' | 'advisory') {
  return waitForDbSignal(database, `SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
    AND wait_event_type='Lock' AND wait_event='${event}' LIMIT 1`, `${event} lock`);
}

async function competingEdits(database: string, first: () => Promise<Reply>, second: () => Promise<Reply>) {
  const requests = await withTableLock(database, 'LOCK TABLE resource_folders IN EXCLUSIVE MODE', async () => {
    const a = first();
    await waitForLock(database, 'relation'); // First writer owns the library lock and is waiting for its folder.
    const b = second();
    await waitForLock(database, 'advisory'); // Second writer is now queued behind the first.
    return [a, b];
  });
  return Promise.all(requests);
}

test('a concurrent rename from an old global snapshot cannot reopen a restricted folder', async t => {
  const { req, database } = await fixture(t);
  const readGlobal = async (actor: string) => (await req(actor, '/api/resources?scope=global')).json().folders[0];
  const [admin, editor] = await Promise.all([readGlobal('admin'), readGlobal('editor')]);
  assert.ok(Number.isSafeInteger(admin.revision) && admin.revision > 0, 'catalog must return the folder revision');
  assert.deepEqual(editor, admin);
  const url = `/api/resources/folders/${editor.id}`;
  const rename = { name: 'Renamed', department: null, position: 2 };
  assertStale(await req('editor', url, rename));
  assert.equal((await req('reader', url, rename)).statusCode, 403);
  assert.equal((await req('', url, rename)).statusCode, 401);
  const [restricted, stale] = await competingEdits(database,
    () => req('admin', url, { name: 'Restricted', department: '#alpha', expectedRevision: admin.revision }),
    () => req('editor', url, { ...rename, expectedRevision: editor.revision }));
  assert.equal(restricted.statusCode, 200, restricted.body);
  assert.equal(restricted.json().folder.revision, admin.revision + 1);
  assertStale(stale);
  const saved = (await req('editor', '/api/resources')).json().folders.find((f: Versioned) => f.id === editor.id);
  assert.deepEqual(saved, restricted.json().folder);
  assert.equal((await req('other', '/api/files/old-general')).statusCode, 404);
  assert.equal((await req('reader', '/api/files/old-general')).body, 'bytes:old-general');
});

test('publication from an old destination snapshot cannot expose a draft to a new audience', async t => {
  const { req, database } = await fixture(t);
  const made = await req('admin', '/api/resources/folders', { name: 'Selected folder', department: '#alpha' });
  assert.equal(made.statusCode, 201, made.body);
  const { id } = made.json().folder;
  const page = async (actor: string) => (await req(actor, '/api/resources')).json();
  const [adminPage, editorPage] = await Promise.all([page('admin'), page('editor')]);
  const [admin, editor] = [adminPage, editorPage].map(p => p.folders.find((f: Versioned) => f.id === id));
  const original = editorPage.items.find((i: Versioned) => i.id === 'old-alpha');
  const draft = await req('editor', '/api/files?scope=resource-draft&name=private.txt', Buffer.from('receipt for alpha'));
  assert.equal(draft.statusCode, 201, draft.body);
  const fileId = draft.json().file.id, direct = `/api/files/${fileId}`;
  const post = { folderId: id, title: 'For alpha', fileId };
  assertStale(await req('editor', '/api/resources/items', post));
  assert.equal((await req('reader', '/api/resources/items', post)).statusCode, 403);
  assert.equal((await req('editor', '/api/resources/items', { ...post, folderId: 'legacy:#beta' })).statusCode, 404);
  const [widened, rejected] = await competingEdits(database,
    () => req('admin', `/api/resources/folders/${id}`, { name: admin.name, department: null, expectedRevision: admin.revision }),
    () => req('editor', '/api/resources/items', { ...post, expectedFolderRevision: editor.revision }));
  assert.equal(widened.statusCode, 200, widened.body);
  assertStale(rejected);
  assertStale(await req('editor', `/api/resources/items/${original.id}`, { ...post,
    expectedRevision: original.revision, expectedFolderRevision: editor.revision }));
  assert.deepEqual((await page('editor')).items.find((i: Versioned) => i.id === original.id), original);
  assert.equal((await req('editor', direct)).body, 'receipt for alpha');
  for (const actor of ['admin', 'reader', 'other']) {
    assert.equal((await req(actor, direct)).statusCode, 404);
    assert.ok(!(await req(actor, '/api/resources')).json().files.some((f: { id: string }) => f.id === fileId));
  }
  assert.equal(sql(database, `SELECT scope FROM files WHERE id='${fileId}'`), 'resource-draft');
  assert.equal(sql(database, `SELECT count(*) FROM resource_items WHERE folder_id='${id}'`), '0');
});

test('a concurrent stale link edit cannot delete the replacement file or claim another draft', async t => {
  const { req, database } = await fixture(t);
  const alphaPage = async (actor: string) => (await req(actor, '/api/resources?scope=%23alpha')).json();
  const folder = (await alphaPage('editor')).folders[0];
  const link = { folderId: folder.id, title: 'Link', url: 'https://example.test/guide' };
  const created = await req('editor', '/api/resources/items', { ...link, expectedFolderRevision: folder.revision });
  assert.equal(created.statusCode, 201, created.body);
  const original = created.json().item;
  assert.ok(Number.isSafeInteger(original.revision) && original.revision > 0, 'create must return the item revision');
  const snapshot = async (who: string) => {
    const page = await alphaPage(who), row = page.items.find((i: Versioned) => i.id === original.id);
    assert.deepEqual(row, original);
    return { expectedRevision: row.revision, expectedFolderRevision: page.folders[0].revision };
  };
  const stage = async (who: string, text: string) => {
    const r = await req(who, '/api/files?scope=resource-draft&name=guide.txt', Buffer.from(text));
    assert.equal(r.statusCode, 201, r.body);
    return r.json().file.id as string;
  };
  const [admin, editor] = await Promise.all([snapshot('admin'), snapshot('editor')]);
  const [winner, unclaimed] = await Promise.all([stage('admin', 'published replacement'), stage('editor', 'unpublished draft')]);
  const url = `/api/resources/items/${original.id}`;
  const replacement = { folderId: folder.id, title: 'Replacement', fileId: winner };
  assertStale(await req('editor', url, { ...link, expectedFolderRevision: editor.expectedFolderRevision }));
  assertStale(await req('editor', url, { ...link, expectedRevision: editor.expectedRevision }));
  const [saved, rejected] = await competingEdits(database,
    () => req('admin', url, { ...replacement, ...admin }),
    () => req('editor', url, { ...link, title: 'Late rename', ...editor }));
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().item.revision, original.revision + 1);
  assertStale(rejected);
  assertStale(await req('editor', url, { ...replacement, ...editor, fileId: unclaimed }));
  assert.deepEqual((await alphaPage('reader')).items.find((i: Versioned) => i.id === original.id), saved.json().item);
  assert.equal((await req('reader', `/api/files/${winner}`)).body, 'published replacement');
  assert.equal((await req('other', `/api/files/${winner}`)).statusCode, 404);
  assert.equal((await req('editor', `/api/files/${unclaimed}`)).body, 'unpublished draft');
  assert.equal((await req('reader', `/api/files/${unclaimed}`)).statusCode, 404);
  assert.equal(sql(database, `SELECT scope FROM files WHERE id='${unclaimed}'`), 'resource-draft');
  assert.equal(sql(database, `SELECT count(*) FROM audit WHERE subject='${original.id}' AND action='resource.item.update'`), '1');
});

test('existing PostgreSQL resource tables and the v1 SELECT i.* view upgrade without losing rows or revisions', async t => {
  const { req, database, remigrate } = await fixture(t);
  // Recreate the deployed column order (including the columns after i.*). A consumer
  // depending on the old view must continue to work after CREATE OR REPLACE VIEW.
  sql(database, `DROP VIEW resource_item_metadata;
    ALTER TABLE resource_items DROP COLUMN IF EXISTS revision;
    ALTER TABLE resource_folders DROP COLUMN IF EXISTS revision;
    CREATE VIEW resource_item_metadata AS SELECT i.*, f.name AS filename, f.created_at AS file_created_at,
      '{}'::json AS metadata FROM resource_items i LEFT JOIN files f ON f.id=i.file_id;
    CREATE VIEW old_metadata_consumer AS SELECT id,metadata FROM resource_item_metadata;`);
  remigrate();
  const page = (await req('editor', '/api/resources')).json();
  const item = page.items.find((i: Versioned) => i.id === 'old-alpha');
  const folder = page.folders.find((f: Versioned) => f.id === item.folderId);
  assert.ok([item, folder].every(r => Number.isSafeInteger(r.revision) && r.revision > 0));
  const saved = await req('editor', `/api/resources/items/${item.id}`, { folderId: folder.id, title: 'New title',
    fileId: item.file.id, expectedRevision: item.revision, expectedFolderRevision: folder.revision });
  assert.equal(saved.statusCode, 200, saved.body);
  remigrate();
  assert.deepEqual(JSON.parse(sql(database, "SELECT metadata FROM old_metadata_consumer WHERE id='old-alpha'")), saved.json().item);
  assert.equal((await req('reader', '/api/files/old-alpha')).body, 'bytes:old-alpha');
});

test('session revocation cannot commit between authentication and a selected resource listing', async t => {
  const { req, database } = await fixture(t);
  const url = '/api/resources?scope=%23alpha&kind=file';
  const { reading, logout, signal } = await withTableLock(database, 'LOCK TABLE resource_items IN ACCESS EXCLUSIVE MODE', async () => {
    const reading = req('reader', url);
    await waitForLock(database, 'relation'); // Catalog SELECT is blocked after identity has run.
    const logout = req('reader', '/api/auth/logout', {});
    const signal = await waitForDbSignal(database, `SELECT CASE
      WHEN NOT EXISTS (SELECT FROM sessions WHERE user_id='reader') THEN 'revoked'
      WHEN EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE 'DELETE FROM sessions%') THEN 'waiting' END`, 'concurrent session revocation');
    return { reading, logout, signal };
  });
  const [page, revoked] = await Promise.all([reading, logout]);
  assert.equal(signal, 'waiting', 'logout committed while the authorized catalog SELECT was still blocked');
  assert.equal(page.statusCode, 200, page.body);
  assert.deepEqual(page.json().files.map((f: { id: string }) => f.id), ['old-alpha']);
  assert.equal(revoked.statusCode, 204, revoked.body);
  assert.equal((await req('reader', url)).statusCode, 401);
});

test('legacy resources retain their intended audience on listing and direct download, including secondary departments', async t => {
  const { req, database, remigrate } = await fixture(t, true);
  const catalog = async (actor: string) => {
    const result = await req(actor, '/api/resources');
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  };
  const fileIds = (page: { files: { id: string }[] }) => page.files.map(f => f.id).sort();
  const reader = await catalog('reader');
  assert.deepEqual(fileIds(reader), ['old-alpha', 'old-announcements', 'old-general', 'old-general-tag']);
  const global = await catalog('unassigned');
  assert.deepEqual(fileIds(global), ['old-announcements', 'old-general', 'old-general-tag']);
  assert.equal(global.items.find((i: Versioned) => i.id === 'old-announcements').file.id, 'old-announcements');
  assert.equal((await req('unassigned', '/api/files/old-announcements')).body, 'bytes:old-announcements');
  assert.equal((await req('reader', '/api/files/old-beta')).statusCode, 404);
  assert.equal((await req('admin', '/api/files/old-unknown')).statusCode, 404);
  assert.equal((await req('reader', '/api/files/old-alpha')).body, 'bytes:old-alpha');
  assert.deepEqual([...new Set(reader.folders.map((f: { department: string | null }) => f.department))].sort(), ['#alpha', null]);
  assert.ok(reader.items.every((i: { folderId: string; type: string; file: { id: string } }) =>
    reader.folders.some((f: { id: string }) => f.id === i.folderId) && i.type && i.file.id));
  sql(database, "INSERT INTO user_departments(user_id,department) VALUES ('both','#alpha')");
  assert.deepEqual(fileIds(await catalog('both')), ['old-alpha', 'old-announcements', 'old-beta', 'old-general', 'old-general-tag']);
  assert.equal((await req('both', '/api/files/old-alpha')).body, 'bytes:old-alpha');
  sql(database, "DELETE FROM user_departments WHERE user_id='both' AND department='#alpha'");
  assert.equal((await req('both', '/api/files/old-alpha')).statusCode, 404);
  sql(database, "INSERT INTO departments VALUES('#retired','Новый отдел')");
  remigrate();
  assert.equal((await req('admin', '/api/files/old-unknown')).statusCode, 404);
  assert.deepEqual(fileIds(await catalog('reader')), ['old-alpha', 'old-announcements', 'old-general', 'old-general-tag']);
});

test('a resources-v1 upgrade recovers only orphan announcements, not deliberately demoted items or unknown targets', async t => {
  const { req, database, remigrate } = await fixture(t);
  // Model the previously shipped resources-v1 migration: it left the original file
  // intact with no item. Other rows and the v1 completion marker are already authoritative.
  sql(database, `DELETE FROM resource_items WHERE file_id='old-announcements';
    DELETE FROM storage_migrations WHERE name LIKE 'resources-%' AND name<>'resources-v1';
    INSERT INTO departments VALUES('#retired','Later department');`);
  assert.equal((await req('admin', '/api/files/old-announcements')).statusCode, 404);
  const before = (await req('admin', '/api/resources?scope=global')).json().folders[0];
  const restrict = await req('admin', `/api/resources/folders/${before.id}`, {
    name: 'Moved default', department: '#alpha', expectedRevision: before.revision });
  assert.equal(restrict.statusCode, 200, restrict.body);
  // Even if a file retains the historical built-in target, its existing item/folder wins.
  sql(database, `UPDATE files SET target='#announcements' WHERE id='old-general-tag';
    UPDATE resource_items SET id='already-moved' WHERE file_id='old-general-tag';`);
  assert.equal(sql(database, 'SELECT count(*) FROM resource_folders WHERE department IS NULL AND legacy_default'), '0');
  remigrate();
  const page = (await req('unassigned', '/api/resources?scope=global')).json();
  assert.deepEqual(page.files.map((f: { id: string }) => f.id), ['old-announcements']);
  assert.deepEqual(page.items.map((i: Versioned) => i.id), ['old-announcements']);
  const recovered = page.folders.find((f: Versioned) => f.id === page.items[0].folderId);
  assert.equal(recovered.department, null);
  assert.notEqual(recovered.id, before.id);
  assert.equal((await req('unassigned', '/api/files/old-announcements')).body, 'bytes:old-announcements');
  assert.equal((await req('admin', '/api/files/old-unknown')).statusCode, 404);
  assert.equal((await req('unassigned', '/api/files/old-general-tag')).statusCode, 404);
  const kept = (await req('reader', '/api/resources')).json().items.find((i: Versioned) => i.id === 'already-moved');
  assert.equal(kept.folderId, before.id);
  assert.equal((await req('reader', '/api/files/old-general-tag')).body, 'bytes:old-general-tag');
  const move = await req('admin', `/api/resources/folders/${recovered.id}`, {
    name: 'Now beta only', department: '#beta', expectedRevision: recovered.revision });
  assert.equal(move.statusCode, 200, move.body);
  remigrate();
  assert.equal((await req('unassigned', '/api/files/old-announcements')).statusCode, 404);
  assert.equal((await req('other', '/api/files/old-announcements')).body, 'bytes:old-announcements');
});

test('legacy uploads to #announcements publish in the global default and retain the old delete contract', async t => {
  const { req } = await fixture(t);
  const path = '/api/files?scope=resource&target=%23announcements&name=notice.txt';
  const bytes = Buffer.from('published announcement');
  assert.equal((await req('reader', path, bytes)).statusCode, 403);
  const published = await req('editor', path, bytes);
  assert.equal(published.statusCode, 201, published.body);
  const file = published.json().file;
  const page = (await req('unassigned', '/api/resources?scope=global')).json();
  const item = page.items.find((i: Versioned) => i.id === file.id);
  assert.deepEqual(item.file, file);
  assert.equal(page.folders.find((f: Versioned) => f.id === item.folderId).department, null);
  assert.ok(page.files.some((f: { id: string }) => f.id === file.id));
  assert.equal((await req('unassigned', `/api/files/${file.id}`)).body, bytes.toString());
  assert.equal((await req('editor', `/api/resources/${file.id}/delete`, {})).statusCode, 204);
  assert.equal((await req('unassigned', `/api/files/${file.id}`)).statusCode, 404);
});

test('folders and links validate metadata, honor both ends of a move, and support catalog filters/order', async t => {
  const { req } = await fixture(t);
  const folder = { name: 'Инструкции', department: '#alpha', position: 2 };
  const folderPost = (actor: string, value: unknown, id = '') => req(actor, `/api/resources/folders${id ? '/'+id : ''}`, value);
  const made = await folderPost('editor', folder);
  assert.equal(made.statusCode, 201, made.body);
  const { id, revision } = made.json().folder;
  assert.ok(Number.isSafeInteger(revision) && revision > 0);
  assert.deepEqual(made.json().folder, { id, revision, ...folder });
  assert.equal((await folderPost('reader', folder)).statusCode, 403);
  assert.equal((await folderPost('editor', { ...folder, department: '#beta' })).statusCode, 404);
  assert.equal((await folderPost('admin', { ...folder, department: '#missing' })).statusCode, 404);
  assert.equal((await folderPost('editor', { ...folder, position: -1 })).statusCode, 400);
  const other = (await folderPost('admin', { ...folder, name: 'Закрыто', department: '#beta' })).json().folder;
  const item = { folderId: id, expectedFolderRevision: revision, title: 'Порядок выплат', description: 'Оклад и бонусы', tags: ['Квартал'],
    type: 'Инструкция', url: 'https://example.test/handbook', position: 11 };
  const itemPost = (actor: string, value: unknown, id = '') => req(actor, `/api/resources/items${id ? '/'+id : ''}`, value);
  assert.equal((await itemPost('editor', { ...item, url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await itemPost('editor', { ...item, url: 'https://person@example.test/' })).statusCode, 400);
  assert.equal((await itemPost('editor', { ...item, url: 'http:///no-host' })).statusCode, 400);
  assert.equal((await itemPost('editor', { ...item, url: 'https://example.test/trick\\path' })).statusCode, 400);
  assert.equal((await itemPost('reader', item)).statusCode, 403);
  assert.equal((await itemPost('editor', { ...item, folderId: other.id, expectedFolderRevision: other.revision })).statusCode, 404);
  const created = await itemPost('editor', item);
  assert.equal(created.statusCode, 201, created.body);
  const { id: itemId, revision: itemRevision } = created.json().item;
  const second = (await itemPost('editor', { ...item, title: 'Аванс', position: 12, description: '', tags: [], type: 'Шаблон' })).json().item.id;
  const page = async (filters: Record<string, string>) => (await req('reader', `/api/resources?${new URLSearchParams(filters)}`)).json();
  assert.deepEqual((await page({ scope: '#alpha', kind: 'link' })).items.map((i: { id: string }) => i.id), [itemId, second]);
  assert.deepEqual((await page({ scope: '#alpha', kind: 'link', sort: 'title' })).items.map((i: { id: string }) => i.id), [second, itemId]);
  assert.deepEqual((await page({ q: 'БОНУС', tag: 'квартал', type: 'инструкция', kind: 'link' })).items.map((i: { id: string }) => i.id), [itemId]);
  assert.deepEqual((await page({ scope: '#beta' })).folders, []);
  assert.equal((await req('editor', `/api/resources/folders/${id}/delete`, {})).statusCode, 409);
  assert.equal((await itemPost('editor', { ...item, folderId: other.id, expectedFolderRevision: other.revision, expectedRevision: itemRevision }, itemId)).statusCode, 404);
  assert.equal((await folderPost('editor', { ...folder, department: '#beta', expectedRevision: revision }, id)).statusCode, 404);
  const edited = await itemPost('editor', { ...item, title: 'Изменено', url: 'http://intranet.test/guide', position: 3, expectedRevision: itemRevision }, itemId);
  assert.equal(edited.statusCode, 200, edited.body); assert.equal(edited.json().item.title, 'Изменено');
  assert.equal((await itemPost('admin', { ...item, folderId: other.id, expectedFolderRevision: other.revision, expectedRevision: edited.json().item.revision }, itemId)).statusCode, 200);
  // Moving away revokes the editor; guessing the old ID cannot move it back or delete it.
  assert.equal((await itemPost('editor', { ...item, expectedRevision: itemRevision }, itemId)).statusCode, 404);
  assert.equal((await req('editor', `/api/resources/items/${itemId}/delete`, {})).statusCode, 404);
  assert.equal((await req('editor', `/api/resources/items/${second}/delete`, {})).statusCode, 204);
  assert.equal((await req('editor', `/api/resources/folders/${id}/delete`, {})).statusCode, 204);
});

test('draft bytes are private until an authorized atomic publication; replacement, moving, and both deletion routes revoke old access', async t => {
  const { req, database } = await fixture(t);
  const upload = (who: string, scope: string, target?: string) => req(who, `/api/files?${new URLSearchParams({ name: 'policy.txt', scope, ...(target ? { target } : {}) })}`, Buffer.from('published bytes'));
  const created = await upload('editor', 'resource-draft');
  assert.equal(created.statusCode, 201, created.body);
  const fileId = created.json().file.id, direct = `/api/files/${fileId}`;
  const list = async (actor: string) => (await req(actor, '/api/resources')).json();
  for (const actor of ['editor','admin','reader','other']) assert.ok(!(await list(actor)).files.some((f: { id: string }) => f.id === fileId));
  assert.equal((await req('editor', direct)).body, 'published bytes');
  for (const actor of ['admin','reader','other']) assert.equal((await req(actor, direct)).statusCode, 404);
  assert.equal((await req('admin', `/api/resources/drafts/${fileId}/delete`, {})).statusCode, 404);
  assert.equal((await upload('reader', 'resource-draft')).statusCode, 403);
  const alpha = (await list('editor')).folders.find((f: { department: string }) => f.department === '#alpha');
  const beta = (await list('admin')).folders.find((f: { department: string }) => f.department === '#beta');
  const item = { folderId: alpha.id, expectedFolderRevision: alpha.revision, fileId, title: 'Выплаты', description: 'Приказ', tags: ['2026'], type: 'Приказ', position: 0 };
  assert.equal((await req('admin', '/api/resources/items', item)).statusCode, 404);
  assert.equal((await req('editor', '/api/resources/items', { ...item, folderId: beta.id, expectedFolderRevision: beta.revision })).statusCode, 404);
  assert.equal((await req('reader', direct)).statusCode, 404);
  assert.equal((await req('editor', '/api/resources/items', { ...item, url: 'https://example.test/' })).statusCode, 400);
  const publication = await req('editor', '/api/resources/items', item);
  assert.equal(publication.statusCode, 201, publication.body);
  const id = publication.json().item.id;
  assert.equal(publication.json().item.file.id, fileId);
  assert.equal((await req('editor', `/api/resources/drafts/${fileId}/delete`, {})).statusCode, 404); // Lost create response must not delete a published file.
  assert.equal((await req('editor', '/api/resources/items', item)).statusCode, 404); // Cannot rebind a published, chat, or foreign file.
  assert.equal((await req('reader', direct)).body, 'published bytes');
  assert.equal((await req('other', direct)).statusCode, 404);
  const moved = await req('admin', `/api/resources/items/${id}`, { ...item, folderId: beta.id, expectedFolderRevision: beta.revision, expectedRevision: publication.json().item.revision });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal((await req('reader', direct)).statusCode, 404);
  assert.equal((await req('editor', `/api/resources/${fileId}/delete`, {})).statusCode, 404);
  assert.equal((await req('other', direct)).body, 'published bytes');
  assert.equal((await req('other', `/api/resources/${fileId}/delete`, {})).statusCode, 403);
  const replaced = await req('admin', `/api/resources/items/${id}`, { ...item, folderId: beta.id, expectedFolderRevision: beta.revision, expectedRevision: moved.json().item.revision, fileId: null, url: 'https://example.test/new' });
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.equal((await req('admin', direct)).statusCode, 404);
  assert.equal(sql(database, `SELECT count(*) FROM files WHERE id='${fileId}'`), '0');
  const old = await upload('editor', 'resource', '#alpha');
  assert.equal(old.statusCode, 201, old.body);
  const oldId = old.json().file.id;
  assert.equal((await req('other', `/api/files/${oldId}`)).statusCode, 404);
  assert.equal((await upload('editor', 'resource', '#beta')).statusCode, 404);
  assert.equal((await req('editor', `/api/resources/${oldId}/delete`, {})).statusCode, 204);
  assert.equal((await req('admin', `/api/files/${oldId}`)).statusCode, 404);
  const unused = (await upload('editor', 'resource-draft')).json().file.id;
  assert.equal((await req('editor', `/api/resources/drafts/${unused}/delete`, {})).statusCode, 204);
  assert.equal((await req('editor', `/api/files/${unused}`)).statusCode, 404);
});

test('draft expiry and concurrent claims fail closed; folder audience follows the entire folder', async t => {
  const { req, database } = await fixture(t);
  const stage = async () => {
    const r = await req('editor', '/api/files?scope=resource-draft&name=test.txt', Buffer.from('safe receipt'));
    assert.equal(r.statusCode,201,r.body); return r.json().file.id as string;
  };
  const alpha = (await req('editor','/api/resources/folders',{ name:'Папка',department:'#alpha',position:1 })).json().folder;
  const expired = await stage();
  sql(database, "UPDATE files SET created_at=1 WHERE scope='resource-draft' AND owner='editor'");
  assert.equal((await req('editor',`/api/files/${expired}`)).statusCode,404);
  assert.equal((await req('editor','/api/resources/items',{folderId:alpha.id,expectedFolderRevision:alpha.revision,title:'Old',fileId:expired})).statusCode,404);
  const current = await stage();
  assert.equal(sql(database,"SELECT count(*) FROM files WHERE scope='resource-draft' AND created_at=1"),'0');
  const claim = () => req('editor','/api/resources/items',{folderId:alpha.id,expectedFolderRevision:alpha.revision,title:'Receipt',fileId:current});
  assert.deepEqual((await Promise.all([claim(),claim()])).map(r => r.statusCode).sort(),[201,404]);
  const update = (who: string, value: unknown) => req(who,`/api/resources/folders/${alpha.id}`,value);
  assert.equal((await update('editor',{name:'Missing scope',position:1})).statusCode,400);
  assert.equal((await req('other',`/api/files/${current}`)).statusCode,404);
  assert.equal((await update('admin',{name:'Новая папка',department:'#beta',position:2,expectedRevision:alpha.revision})).statusCode,200);
  assert.equal((await req('editor',`/api/files/${current}`)).statusCode,404);
  assert.equal((await req('other',`/api/files/${current}`)).body,'safe receipt');
  assert.equal((await update('editor',{name:'Wrong',department:null,position:0})).statusCode,404);
});
