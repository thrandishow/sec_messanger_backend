import test from 'node:test';
import assert from 'node:assert/strict';
import { expect, fixture, frame, send } from './harness.ts';

test('engagement: an already-open actor list follows another browser’s reads and reaction changes', { timeout: 60_000 }, async t => {
  const app = await fixture(t, 35);
  const [owner, reader] = await Promise.all(['publisher', 'reader'].map(name => app.client(name)));
  for (const actor of [owner, reader]) await frame(actor, e => e.type === 'join' && e.channel === '#announcements' && e.nickname === actor.nickname);
  const announcements = (actor: typeof owner) => actor.page.getByRole('button').filter({ hasText: 'Объявления' }).first();
  const last = (actor: typeof owner) => actor.page.getByRole('article').filter({ hasText: 'История 35.' });
  await announcements(owner).click();
  await last(owner).getByRole('button', { name: 'Кто прочитал: 0' }).click();
  const panel = owner.page.getByRole('dialog', { name: 'Активность сообщения' });
  await expect(panel.getByText('Пока никто не прочитал сообщение.')).toBeVisible();

  await announcements(reader).click();
  await expect(last(reader)).toBeInViewport();
  await expect(panel.getByRole('heading', { name: 'Прочитали · 1' })).toBeVisible();
  const timestamp = await panel.locator('li', { hasText: 'reader' }).locator('time').getAttribute('datetime');
  assert.ok(timestamp && Number.isFinite(Date.parse(timestamp)));
  const unseen = await owner.page.request.get('/api/messages/1/activity');
  assert.equal(unseen.status(), 200); assert.deepEqual((await unseen.json()).readers, [], 'loading history below the fold is not a read');

  await last(reader).getByRole('button', { name: 'Добавить реакцию' }).click();
  const picker = reader.page.getByRole('dialog', { name: 'Активность сообщения' });
  const thumbs = picker.getByRole('button', { name: '👍 Нравится' });
  await thumbs.click(); await expect(thumbs).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByRole('list', { name: 'Выбрали 👍' }).getByText('reader')).toBeVisible();
  await reader.page.keyboard.press('Escape');
  await expect(last(reader).getByRole('button', { name: 'Добавить реакцию' })).toBeFocused();
  const badge = last(reader).getByRole('button', { name: 'Реакция 👍: 1' });
  await expect(badge).toHaveAttribute('aria-pressed', 'true'); await badge.click();
  await expect(panel.getByText('Реакций пока нет.')).toBeVisible();
  assert.equal(await panel.locator('li', { hasText: 'reader' }).locator('time').getAttribute('datetime'), timestamp);
  await owner.page.keyboard.press('Escape'); await expect(panel).not.toBeVisible();
  await expect(last(owner).getByRole('button', { name: 'Кто прочитал: 1' })).toBeFocused();
});

test('engagement: a newly delivered message behind the profile dialog stays unread until dismissal', { timeout: 45_000 }, async t => {
  const app = await fixture(t);
  const [owner, reader] = await Promise.all(['publisher', 'reader'].map(name => app.client(name)));
  for (const actor of [owner, reader]) await frame(actor, e => e.type === 'join' && e.channel === '#general' && e.nickname === actor.nickname);
  await reader.page.getByRole('button', { name: 'Меню профиля' }).click();
  const profile = reader.page.getByRole('dialog', { name: 'Профиль' }); await expect(profile).toBeVisible();
  const text = 'Новое сообщение под открытым диалогом'; await send(owner, text);
  const delivered = await frame(reader, e => e.type === 'message' && e.text === text);
  const id = delivered.id; assert.ok(id);
  const covered = reader.page.locator('article').filter({ hasText: text });
  await expect(covered).toBeInViewport();
  // Wait beyond the real client's dwell threshold, without changing browser visibility or timers.
  await reader.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 1200)));
  const detail = await owner.page.request.get(`/api/messages/${id}/activity`);
  assert.equal(detail.status(), 200); assert.deepEqual((await detail.json()).readers, []);
  await profile.getByRole('button', { name: 'Закрыть окно' }).click();
  await expect(owner.page.getByRole('article').filter({ hasText: text }).getByRole('button', { name: 'Кто прочитал: 1' })).toBeVisible();
});
