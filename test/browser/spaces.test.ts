import test from 'node:test';
import assert from 'node:assert/strict';
import { expect, fixture, frame, group, menu, openRoom, send, type Client } from './harness.ts';

const alpha = 'Альфа', beta = 'Бета', shared = 'Вне отделов';

async function createRoom(actor: Client, name: string, slug: string, scope: string, kind: 'channel' | 'chat') {
  const page = actor.page;
  await page.getByRole('button', { name: 'Новый чат' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Создать чат или канал' }).click();
  const form = page.getByRole('dialog', { name: 'Создать чат или канал' });
  await form.getByLabel('Название', { exact: true }).fill(name);
  await form.getByLabel('Адрес комнаты').fill(slug);
  await form.getByLabel('Тип комнаты').selectOption(kind);
  const placement = form.getByLabel('Где разместить');
  await expect(placement.locator('option:checked')).toBeDisabled();
  await expect(placement.getByRole('option', { name: `Отдел: ${beta}`, includeHidden: true })).toHaveCount(0);
  assert.equal(await placement.evaluate((el: HTMLSelectElement) => el.validity.valueMissing), true,
    'the form cannot default to publishing to the whole organization');
  if (scope === '__global__') {
    await placement.selectOption({ label: 'Вне отделов: видят все сотрудники' });
    await expect(placement).toHaveValue('__global__');
  } else await placement.selectOption(scope);
  await form.getByRole('button', { name: 'Создать комнату' }).click();
  await expect(form).not.toBeVisible();
}

test('employee and department forms save multiple memberships; removing one revokes only its access', { timeout: 90_000 }, async t => {
  const app = await fixture(t);
  const owner = await app.client('publisher');
  const panel = await menu(owner, 'Управление и аудит');
  await panel.getByRole('button', { name: 'Отделы', exact: true }).click();
  await panel.getByLabel('Название отдела').fill('Архив');
  await panel.getByLabel('Адрес основного чата').fill('archive');
  await panel.getByRole('checkbox', { name: 'reader', exact: true }).check();
  await panel.getByRole('button', { name: 'Создать отдел', exact: true }).click();
  await expect(panel.getByRole('button', { name: /Архив.*Изменить/ })).toBeVisible();

  await panel.getByRole('button', { name: 'Сотрудники', exact: true }).click();
  await panel.getByRole('button', { name: /^reader\b/ }).click();
  const membership = panel.getByRole('group', { name: 'Отделы сотрудника' });
  await expect(membership.getByRole('checkbox', { name: alpha })).toBeChecked();
  await expect(membership.getByRole('checkbox', { name: 'Архив' })).toBeChecked();
  await expect(membership.getByRole('checkbox', { name: beta })).not.toBeChecked();
  await membership.getByRole('checkbox', { name: beta }).check();
  const [saved] = await Promise.all([
    owner.page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/api/admin/users/')),
    panel.getByRole('button', { name: 'Сохранить', exact: true }).click(),
  ]);
  assert.equal(saved.status(), 200, `Saving employee memberships: ${saved.status()} ${(await saved.text()).slice(0, 300)}`);
  await expect(panel.getByRole('heading', { name: 'Создать аккаунт' })).toBeVisible();

  await panel.getByRole('textbox', { name: 'Ник', exact: true }).fill('newhire');
  await panel.getByLabel('Пароль', { exact: true }).fill(app.password);
  for (const dept of [alpha, beta]) await membership.getByRole('checkbox', { name: dept }).check();
  await panel.getByRole('button', { name: 'Создать аккаунт', exact: true }).click();
  await expect(panel.getByRole('button', { name: /^newhire\b/ })).toBeVisible();
  const [member, newhire] = await Promise.all(['reader', 'newhire'].map(nick => app.client(nick)));
  for (const dept of [alpha, beta]) await expect(group(newhire, dept)).toBeVisible();
  await expect(group(newhire, 'Архив')).toHaveCount(0);
  for (const dept of [alpha, beta, 'Архив']) await expect(group(member, dept)).toBeVisible();
  await member.page.getByRole('button', { name: 'Меню профиля' }).click();
  await expect(member.page.getByRole('dialog').getByRole('button', { name: 'Управление и аудит' })).toHaveCount(0);
  await member.page.getByRole('button', { name: 'Закрыть окно' }).click();

  await panel.getByRole('button', { name: 'Отделы', exact: true }).click();
  await panel.getByRole('button', { name: /Архив.*Изменить/ }).click();
  await expect(panel.getByRole('checkbox', { name: 'reader', exact: true })).toBeChecked();
  await panel.getByRole('checkbox', { name: 'reader', exact: true }).uncheck();
  await panel.getByRole('button', { name: 'Сохранить отдел' }).click();
  await expect(panel.getByRole('heading', { name: 'Создать отдел' })).toBeVisible();
  const me = await member.page.request.get('/api/auth/me');
  assert.equal(me.status(), 401, 'changing membership invalidates the previously authenticated browser session');
  await member.page.context().close();
  const fresh = await app.client('reader');
  await expect(group(fresh, alpha)).toBeVisible();
  await expect(group(fresh, beta)).toBeVisible();
  await expect(group(fresh, 'Архив')).toHaveCount(0);
  assert.equal((await fresh.page.request.get('/api/history?target=%23archive')).status(), 403);
});

test('open clients discover new scoped channels and shared chats without reloading; member cannot publish in a channel', { timeout: 90_000 }, async t => {
  const app = await fixture(t);
  const [owner, reader, outsider] = await Promise.all(['editor', 'reader', 'outsider'].map(nick => app.client(nick)));
  const news = 'Бюллетень отдела', common = 'Открытый разговор';
  const checkpoint = reader.frames.length;
  await createRoom(owner, news, 'alpha-bulletin', '#alpha', 'channel');
  await frame(reader, f => f.type === 'directory_changed', checkpoint);
  await expect(group(reader, alpha).getByRole('button', { name: new RegExp(news) })).toBeVisible();
  await openRoom(reader, alpha, news);
  await expect(reader.page.getByText(/Только чтение/)).toBeVisible();
  await expect(reader.page.getByRole('textbox', { name: 'Сообщение' })).toHaveCount(0);
  await expect(reader.page.getByLabel('Прикрепить документ')).toHaveCount(0);
  await frame(reader, f => f.type === 'join' && f.channel === '#alpha-bulletin' && f.nickname === 'reader');
  const note = 'Новая публикация для участников отдела';
  await send(owner, note);
  await expect(reader.page.getByRole('log').getByText(note, { exact: true })).toBeVisible();

  // A later public creation is a positive processing barrier for the excluded client as well.
  const outsideCheckpoint = outsider.frames.length;
  await createRoom(owner, common, 'open-talk', '__global__', 'chat');
  await frame(outsider, f => f.type === 'directory_changed', outsideCheckpoint);
  for (const person of [reader, outsider]) {
    await expect(group(person, shared).getByRole('button', { name: new RegExp(common) })).toBeVisible();
  }
  await expect(outsider.page.getByRole('navigation', { name: 'Диалоги' }).getByText(news)).toHaveCount(0);
  assert.equal((await outsider.page.request.get('/api/history?target=%23alpha-bulletin')).status(), 403);
  assert.equal(outsider.frames.some(f => f.type === 'message' && f.text === note), false);
  await openRoom(outsider, shared, common);
  await frame(owner, f => f.type === 'join' && f.channel === '#open-talk' && f.nickname === owner.nickname);
  await send(outsider, 'В общий чат можно писать');
  await expect(owner.page.getByRole('log').getByText('В общий чат можно писать', { exact: true })).toBeVisible();
  await outsider.page.getByRole('button', { name: 'Новый чат' }).click();
  await expect(outsider.page.getByRole('dialog').getByRole('button', { name: 'Создать чат или канал' })).toHaveCount(0);
  for (const actor of [owner, reader, outsider]) assert.equal(actor.frames.filter(f => f.type === 'ready').length, 1, 'no reload or reconnection');
});
