import test from 'node:test';
import assert from 'node:assert/strict';
import { expect, fixture, menu } from './harness.ts';

test('resource editor publishes scoped bytes without a public interval and a reader can search but cannot edit', { timeout: 75_000 }, async t => {
  const app = await fixture(t);
  const [editor, member, outsider] = await Promise.all(['editor', 'reader', 'outsider'].map(n => app.client(n)));
  const dialog = await menu(editor, 'Полезные ресурсы');
  await dialog.getByRole('button', { name:'Новая папка', exact:true }).click();
  await dialog.getByLabel('Название папки').fill('Отчётность');
  await expect(dialog.getByLabel('Кому доступна папка').locator('option[value="#beta"]')).toHaveCount(0);
  await dialog.getByLabel('Кому доступна папка').selectOption('#alpha');
  await dialog.getByRole('button', { name:'Сохранить', exact:true }).click();
  await dialog.getByRole('button', {name:'Добавить материал в папку Отчётность'}).click();
  await dialog.getByRole('combobox', {name:'Формат', exact:true}).selectOption('file');
  await dialog.getByLabel('Файл до 10 МиБ').setInputFiles({ name:'receipt.txt', mimeType:'text/plain', buffer:Buffer.from('fixture-only receipt') });
  await dialog.getByLabel('Название материала').fill('Расчёт за квартал');
  await dialog.getByLabel('Тип материала').fill('Шаблон');
  await dialog.getByLabel('Теги через запятую').fill('Отчёты, Квартал');
  const release = Promise.withResolvers<void>();
  await editor.page.route('**/api/resources/items', async route => {
    await release.promise;
    await route.continue();
  }, { times:1 });
  let path: string;
  try {
    const [post] = await Promise.all([editor.page.waitForRequest(r => new URL(r.url()).pathname === '/api/resources/items' && r.method() === 'POST'),
      dialog.getByRole('button', {name:'Сохранить', exact:true}).click()]);
    const fileId = post.postDataJSON().fileId as string;
    assert.ok(fileId);
    path = `/api/files/${encodeURIComponent(fileId)}`;
    for (const actor of [member,outsider]) {
      assert.equal((await actor.page.request.get(path)).status(), 404);
      assert.ok(!(await (await actor.page.request.get('/api/resources')).json()).files.some((f: {id:string}) => f.id === fileId));
    }
  } finally { release.resolve(); }
  await expect(dialog.getByRole('link', {name:'Расчёт за квартал'})).toBeVisible();
  assert.equal(await (await member.page.request.get(path)).text(), 'fixture-only receipt');
  assert.equal((await outsider.page.request.get(path)).status(), 404);
  const read = await menu(member, 'Полезные ресурсы');
  await member.page.setViewportSize({width:390,height:844});
  await read.getByRole('searchbox', {name:'Поиск по ресурсам'}).fill('отчёты');
  await expect(read.getByRole('link', {name:'Расчёт за квартал'})).toBeVisible();
  await expect(read.getByRole('button', {name:/Редактировать|Новая папка|Добавить материал/})).toHaveCount(0);
  assert.ok(await read.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'no horizontal overflow on a phone');
  await dialog.getByRole('button', {name:'Редактировать материал Расчёт за квартал'}).click();
  await dialog.getByLabel('Название материала').fill('Новая редакция');
  await dialog.getByRole('combobox', {name:'Формат', exact:true}).selectOption('link');
  await dialog.getByLabel('Адрес ссылки').fill('https://example.test/guide');
  await dialog.getByRole('button', {name:'Сохранить', exact:true}).click();
  await expect(dialog.getByRole('link', {name:'Новая редакция'})).toHaveAttribute('href','https://example.test/guide');
  assert.equal((await member.page.request.get(path)).status(),404);
});
