import test from 'node:test';
import assert from 'node:assert/strict';
import {expect, fixture, frame} from './harness.ts';

test('a saved room only opens once its authorized catalog entry arrives; retry never creates it twice', {timeout:50_000}, async t => {
  const app = await fixture(t);
  const owner = await app.client('publisher'), page = owner.page;
  const response = await page.request.get('/api/directory');
  assert.equal(response.status(),200);
  const previous = await response.json();
  const slug = 'one-saved-room', name = 'Комната для планирования';
  let creates = 0, oldReads = 0, usePrevious = true;
  page.on('request', r => {
    if (new URL(r.url()).pathname === '/api/rooms' && r.method() === 'POST') creates++;
  });
  // Replay only this authorized actor's exact pre-create snapshot to model delayed catalog reads.
  // Room creation, session authentication, the later catalog, and the WS join use real services.
  await page.route('**/api/directory', async r => {
    if (creates && usePrevious) { oldReads++; await r.fulfill({json:previous}); }
    else await r.continue();
  });
  await page.getByRole('button',{name:'Новый чат'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Создать чат или канал'}).click();
  const form = page.getByRole('dialog',{name:'Создать чат или канал'});
  await form.getByLabel('Название',{exact:true}).fill(name);
  await form.getByLabel('Адрес комнаты').fill(slug);
  await form.getByLabel('Где разместить').selectOption('#alpha');
  await form.getByRole('button',{name:'Создать комнату'}).click();
  await expect.poll(async () => !(await form.count()) ? 'opened' : await form.getByRole('alert').count() ? 'not-yet-listed' : 'loading',
    {timeout:22_000}).not.toBe('loading');
  assert.equal(await form.count(),1,'must not open an unlisted room as if its catalog were ready');
  await expect(form.getByRole('alert')).toContainText('Комната создана');
  assert.ok(oldReads > 1,'a transient, unapplied entry gets a bounded retry before a manual retry is offered');
  assert.equal(creates,1);
  usePrevious = false;
  await form.getByRole('button',{name:'Открыть созданную комнату'}).click();
  await expect(form).not.toBeVisible();
  await expect(page.locator('.chat-identity strong')).toHaveText(name);
  await frame(owner, f => f.type === 'join' && f.channel === '#'+slug && f.nickname === owner.nickname);
  assert.equal(creates,1,'retry only rereads the catalog');
});
