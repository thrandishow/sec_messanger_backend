import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { Locator } from 'playwright';
import { stop } from '../helpers.ts';
import { chromium, expect, fixture, frame, listeningLine, openRoom, send, type Client, type Frame } from './harness.ts';

const announcements = (a: Client) => openRoom(a, 'Вне отделов', 'Объявления');
const bubble = (a: Client, text: string) => a.page.getByRole('log', { name: 'Сообщения' }).getByRole('article').filter({ has: a.page.getByText(text, { exact: true }) });
const badge = (b: Locator, emoji: string, count: number) => b.getByRole('button', { name: `Реакция ${emoji}: ${count}`, exact: true });
const dialog = (a: Client) => a.page.getByRole('dialog', { name: 'Активность сообщения' });
const changed = (id: number) => (f: Frame) => f.type === 'activity_changed' && f.ids?.includes(id) === true;
async function details(who: Client, id: number) {
  const r = await who.page.request.get(`/api/messages/${id}/activity`);
  assert.equal(r.status(), 200);
  return await r.json() as { readers: { nickname: string; readAt: string }[]; reactions: { emoji: string; users: { nickname: string }[] }[] };
}
async function choose(actor: Client, row: Locator, label: string) {
  await row.getByRole('button', { name: 'Добавить реакцию' }).click();
  const d = dialog(actor);
  const choice = d.getByRole('button', { name: label, exact: true });
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await d.getByRole('button', { name: 'Закрыть окно' }).click();
}

test('read-only channel: visible read time, grouped reactions and actor lists update for both connected clients', { timeout: 90_000 }, async t => {
  const app = await fixture(t);
  const [writer, reader] = await Promise.all(['publisher', 'reader'].map(name => app.client(name)));
  await Promise.all([writer, reader].map(announcements));
  await Promise.all([writer, reader].map(a => frame(a, f => f.type === 'join' && f.channel === '#announcements' && f.nickname === a.nickname)));
  await expect(reader.page.getByText(/Только чтение/)).toBeVisible();
  const text = 'Сообщение для проверки откликов';
  const before = writer.frames.length;
  await send(writer, text);
  const delivered = await frame(reader, f => f.type === 'message' && f.text === text);
  assert.ok(delivered.id && Number.isSafeInteger(delivered.id));
  const id = delivered.id, mine = bubble(writer, text), theirs = bubble(reader, text);
  await expect(theirs).toBeInViewport();
  await frame(writer, changed(id), before);
  const whoRead = mine.getByRole('button', { name: 'Кто прочитал: 1', exact: true });
  await whoRead.click();
  const info = dialog(writer);
  await expect(info.getByRole('heading', { name: 'Прочитали · 1' })).toBeVisible();
  const time = info.getByRole('listitem').filter({ hasText: 'reader' }).locator('time');
  await expect(time).toBeVisible();
  const stamp = await time.getAttribute('datetime'); assert.ok(stamp && Number.isFinite(Date.parse(stamp)));
  assert.deepEqual((await details(writer, id)).readers, [{ nickname: 'reader', readAt: stamp }]);
  await info.getByRole('button', { name: 'Закрыть окно' }).click();

  const firstReaction = writer.frames.length;
  await choose(reader, theirs, '👍 Нравится');
  await frame(writer, changed(id), firstReaction);
  await expect(badge(mine, '👍', 1)).toHaveAttribute('aria-pressed', 'false');
  const secondReaction = reader.frames.length;
  await badge(mine, '👍', 1).click();
  await frame(reader, changed(id), secondReaction);
  await expect(badge(theirs, '👍', 2)).toHaveAttribute('aria-pressed', 'true');
  await choose(writer, mine, '🎉 Поздравляю');
  await expect(badge(theirs, '🎉', 1)).toHaveAttribute('aria-pressed', 'false');
  await whoRead.click();
  const thumbs = info.getByRole('list', { name: 'Выбрали 👍' }).getByRole('listitem');
  await expect(thumbs).toHaveText(['publisher', 'reader']);
  await expect(info.getByRole('list', { name: 'Выбрали 🎉' }).getByRole('listitem')).toHaveText(['publisher']);

  // Keep the author's detail dialog open while the reader removes only their own reaction.
  const removal = writer.frames.length;
  await badge(theirs, '👍', 2).click();
  await frame(writer, changed(id), removal);
  await expect(thumbs).toHaveText(['publisher']);
  await expect(info.getByRole('list', { name: 'Выбрали 🎉' }).getByRole('listitem')).toHaveText(['publisher']);
  await info.getByRole('button', { name: 'Закрыть окно' }).click();
  await expect(badge(theirs, '👍', 1)).toHaveAttribute('aria-pressed', 'false');
  await expect(badge(mine, '👍', 1)).toHaveAttribute('aria-pressed', 'true');
  await badge(mine, '👍', 1).click();
  await expect(theirs.getByRole('button', { name: /^Реакция 👍:/ })).toHaveCount(0);
  const saved = await details(writer, id);
  assert.deepEqual(saved.reactions, [{ emoji: '🎉', users: [{ nickname: 'publisher' }] }]);
  assert.deepEqual(saved.readers, [{ nickname: 'reader', readAt: stamp }]);
});

test('loading history is not reading it: only exposed rows acquire a persisted receipt until the reader scrolls', { timeout: 60_000 }, async t => {
  const count = 40, app = await fixture(t, count);
  const reader = await app.client('reader');
  assert.deepEqual((await details(reader, count)).readers, [], 'an inactive room is not read');
  await announcements(reader);
  const oldest = bubble(reader, 'История 1.'), newest = bubble(reader, `История ${count}.`);
  await expect(oldest).toBeAttached(); await expect(oldest).not.toBeInViewport();
  await expect(newest).toBeInViewport({ ratio: 0.6 });
  await expect.poll(async () => (await details(reader, count)).readers.map(r => r.nickname)).toEqual(['reader']);
  assert.deepEqual((await details(reader, 1)).readers, [], 'oldest row is rendered but offscreen after bottom rows have been read');
  await oldest.scrollIntoViewIfNeeded();
  await expect(oldest).toBeInViewport({ ratio: 0.6 });
  await expect(newest).not.toBeInViewport();
  await expect.poll(async () => (await details(reader, 1)).readers.map(r => r.nickname)).toEqual(['reader']);
});

test('a genuinely hidden Chromium tab receives a message without marking it read until it is foregrounded', { timeout: 75_000 }, async t => {
  const app = await fixture(t), writer = await app.client('publisher');
  // Standard Playwright pages emulate focus/visibility. Attach to our OWN temporary full
  // Chromium profile without default overrides to exercise the actual browser tab switch.
  const process = spawn(chromium.executablePath(), ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${join(app.dir, 'chromium')}`,
    '--window-size=1180,720', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  app.onClose(() => process.pid && stop(process));
  const endpoint = await listeningLine(process, line => line.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1]);
  const chrome = await chromium.connectOverCDP(endpoint, { noDefaults: true }); app.onClose(() => chrome.close());
  const context = chrome.contexts()[0]!;
  const reader = await app.client('reader', context);
  await frame(reader, f => f.type === 'join' && f.channel === '#general' && f.nickname === 'reader');
  const cover = await context.newPage(); await cover.bringToFront();
  await expect.poll(() => reader.page.evaluate(() => document.visibilityState)).toBe('hidden');
  const text = 'Доставлено, пока вкладка скрыта';
  await send(writer, text);
  const received = await frame(reader, f => f.type === 'message' && f.text === text);
  assert.ok(received.id); const id = received.id;
  await expect(bubble(reader, text)).toBeAttached(); // live DOM delivery, not a later history load
  // Two real timer ticks in the receiving, still-hidden document exceed the dwell window.
  // No fake timers, DOM overrides, synthetic visibility events or mutation of receipt state.
  const stayedHidden = await reader.page.evaluate(async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 1000));
    await tick(); const before = document.hidden; await tick(); return before && document.hidden;
  });
  assert.equal(stayedHidden, true);
  assert.deepEqual((await details(writer, id)).readers, []);
  await reader.page.bringToFront();
  await expect.poll(() => reader.page.evaluate(() => [document.visibilityState, document.hasFocus()])).toEqual(['visible', true]);
  await expect(bubble(reader, text)).toBeInViewport();
  await expect(bubble(writer, text).getByRole('button', { name: 'Кто прочитал: 1' })).toBeVisible();
  assert.deepEqual((await details(writer, id)).readers.map(r => r.nickname), ['reader']);
});
