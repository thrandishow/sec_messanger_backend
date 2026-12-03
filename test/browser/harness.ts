import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { brokerBinary, legacyDatabase, startApi, stop } from '../helpers.ts';
import { serveExport } from './proxy.ts';

// A separately installed, pinned Playwright can be reused in offline environments.
const require = createRequire(import.meta.url);
const pw: typeof import('playwright/test') = require(`${process.env.SHIFR_PLAYWRIGHT_MODULE ?? 'playwright'}/test`);
export const expect = pw.expect.configure({ timeout: 8_000 });
export const chromium = pw.chromium;
export type Frame = { type: string; nickname?: string; text?: string; channel?: string; from?: string; id?: number; ids?: number[] };
export type Client = { page: Page; nickname: string; frames: Frame[] };

// Wait for readiness of a process THIS fixture started; no global ports or process polling.
export function listeningLine(child: ChildProcess, extract: (line: string) => string | undefined) {
  return new Promise<string>((done, fail) => {
    const stream = createInterface({ input: child.stderr! });
    const error = (e: Error) => { finish(); fail(e); };
    const exit = () => error(new Error('Fixture process exited before announcing its listener'));
    const timer = setTimeout(() => error(new Error('Fixture process failed to announce its listener')), 12_000);
    function finish() { clearTimeout(timer); stream.close(); child.off('error', error); child.off('exit', exit); child.stderr?.resume(); }
    child.once('error', error); child.once('exit', exit);
    stream.on('line', line => { const match = extract(line); if (match) { finish(); done(match); } });
  });
}

function checkIsolation() {
  const name = process.env.SHIFR_TEST_PG;
  assert.match(name ?? '', /^shifr-pg-test-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/, 'Use node scripts/test-postgres.mjs test/browser/*.test.ts');
  assert.equal(process.env.DATABASE_URL, undefined);
  assert.equal(process.env.PGHOST, '127.0.0.1'); assert.equal(process.env.PGUSER, 'postgres');
  assert.equal(execFileSync('docker', ['port', name!, '5432/tcp'], { encoding: 'utf8' }).trim(), `127.0.0.1:${process.env.PGPORT}`);
  const [image, mounts] = execFileSync('docker', ['inspect', '--format', '{{.Config.Image}}|{{json .HostConfig.Tmpfs}}', name!], { encoding: 'utf8' }).trim().split('|');
  assert.equal(image, 'postgres:17-bookworm');
  assert.ok(Object.hasOwn(JSON.parse(mounts!), '/var/lib/postgresql/data'), 'Refusing a non-disposable database');
}

export async function fixture(t: TestContext, history = 0) {
  checkIsolation();
  const cleanup: (() => unknown | Promise<unknown>)[] = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) { try { await close(); } catch (e) { errors.push(e); } }
    if (errors.length) throw new AggregateError(errors, 'Browser test teardown failed');
  });
  const dir = mkdtempSync(join(tmpdir(), 'shifr-browser-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const proxy = await serveExport(resolve(process.env.SHIFR_WEB_DIST ?? '../project_front/out'));
  cleanup.push(proxy.close);
  const token = randomBytes(32).toString('hex');
  const broker = spawn(brokerBinary, [], { env: { ...process.env, BROKER_BIND: '127.0.0.1:0', BROKER_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'] });
  cleanup.push(() => broker.pid && stop(broker));
  const port = await listeningLine(broker, line => line.match(/listening on 127\.0\.0\.1:(\d+)$/)?.[1]);

  const file = join(dir, 'synthetic.sqlite');
  const password = randomBytes(18).toString('hex');
  const seed = legacyDatabase(file);
  try {
    const publisher = seed.account('publisher', password);
    for (const nick of ['reader', 'outsider', 'editor']) seed.account(nick, password);
    seed.db.exec(`ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'member'; ALTER TABLE users ADD COLUMN department TEXT;
      CREATE TABLE departments(channel TEXT PRIMARY KEY, name TEXT);
      INSERT INTO departments VALUES('#alpha','Альфа'),('#beta','Бета');
      UPDATE users SET role='admin' WHERE nickname='publisher'; UPDATE users SET role='moderator' WHERE nickname='editor';
      UPDATE users SET department='#alpha' WHERE nickname IN ('reader','editor'); UPDATE users SET department='#beta' WHERE nickname='outsider';`);
    if (history) {
      seed.db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY, sender TEXT, recipient TEXT, target TEXT, text TEXT, time TEXT, file_id TEXT)');
      const add = seed.db.prepare("INSERT INTO messages VALUES(?,?,NULL,'#announcements',?,?,NULL)");
      for (let id = 1; id <= history; id++) add.run(id, publisher, `История ${id}.`, new Date(Date.UTC(2025, 0, 1, 0, 0, id)).toISOString());
    }
  } finally { seed.db.close(); }
  const api = await startApi({ DATABASE_PATH: file, BROKER_TOKEN: token, BROKER_PORT: port, ALLOWED_ORIGINS: proxy.origin });
  cleanup.push(api.close); proxy.attach(api.port);
  const browser = await chromium.launch({ channel: 'chromium', headless: true }); cleanup.push(() => browser.close());
  const origin = proxy.origin;
  async function client(nickname: string, context?: BrowserContext) {
    context ??= await browser.newContext({ baseURL: origin, viewport: { width: 1180, height: 720 }, locale: 'ru-RU', serviceWorkers: 'block' });
    // Never let an incorrectly built export reach an embedded live API endpoint.
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'));
    const targetWs = origin.replace(/^http/, 'ws') + '/ws';
    await context.routeWebSocket(url => url.href !== targetWs, ws => ws.close({ code: 1008, reason: 'Outside test origin' }));
    const page = await context.newPage(); page.setDefaultTimeout(8_000);
    const frames: Frame[] = [], problems: string[] = [];
    page.on('pageerror', error => problems.push(error.message));
    page.on('websocket', ws => {
      if (ws.url() !== targetWs) { problems.push('Unexpected WebSocket origin'); return; }
      ws.on('framereceived', ({ payload }) => frames.push(JSON.parse(payload.toString())));
    });
    t.after(() => assert.deepEqual(problems, [], `Unhandled client errors for ${nickname}`));
    await page.goto(origin);
    await page.getByRole('textbox', { name: 'Ник', exact: true }).fill(nickname);
    await page.getByPlaceholder('Ваш пароль').fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    const actor = { page, nickname, frames };
    await frame(actor, f => f.type === 'ready' && f.nickname === nickname);
    await expect(page.getByRole('button', { name: 'Меню профиля' })).toBeVisible();
    return actor;
  }
  return { origin, dir, password, client, onClose: (fn: () => unknown) => cleanup.push(fn) };
}

export async function frame(actor: Client, match: (f: Frame) => boolean, since = 0): Promise<Frame> {
  const find = () => actor.frames.slice(since).find(match);
  await expect.poll(find, { message: `${actor.nickname}: missing real WS frame ${match}` }).toBeDefined();
  return find()!;
}
export function group(actor: Client, name: string) {
  return actor.page.getByRole('navigation', { name: 'Диалоги' }).getByRole('region', { name, exact: true });
}
export async function openRoom(actor: Client, section: string, name: string) {
  await group(actor, section).getByRole('button').filter({ hasText: name }).click();
}
export async function menu(actor: Client, action: string) {
  await actor.page.getByRole('button', { name: 'Меню профиля' }).click();
  await actor.page.getByRole('dialog').getByRole('button', { name: action, exact: true }).click();
  return actor.page.getByRole('dialog');
}
export async function send(actor: Client, text: string) {
  await actor.page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(text);
  await actor.page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await expect(actor.page.getByRole('log').getByText(text, { exact: true })).toBeVisible();
}
