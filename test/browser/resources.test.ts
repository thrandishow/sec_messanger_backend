import test from 'node:test';
import assert from 'node:assert/strict';
import type { Locator } from 'playwright';
import { expect, fixture, menu, type Client } from './harness.ts';

const library = 'Полезные ресурсы', folder = 'Практика отдела', common = 'Справочная', title = 'Инструкция по сверке';
const fileName = 'acceptance-guide.txt', bytes = Buffer.from('Synthetic guide only.\n');
async function createFolder(panel: Locator, name: string, scope: string) {
  await panel.getByRole('button', { name: /^(?:Новая )?папка$/i }).click();
  await panel.getByLabel('Название папки').fill(name);
  await panel.getByLabel('Кому доступна папка').selectOption(scope);
  await panel.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(panel.getByRole('button', { name: `Добавить материал в папку ${name}`, exact: true })).toBeVisible();
}
async function deniedDirectly(client: Client, url: string) {
  const tab = await client.page.context().newPage();
  try {
    const response = await tab.goto(url);
    assert.equal(response?.status(), 404, 'the same known fixture URL must not disclose a file outside this audience');
    assert.match(response!.headers()['content-type'], /json/);
    assert.equal((await response!.body()).includes(bytes), false);
  } finally { await tab.close(); }
}

test('publishing a folder, file and link respects filters and enforces the current folder audience on the download URL', { timeout: 90_000 }, async t => {
  const app = await fixture(t);
  const [owner, reader, outsider] = await Promise.all(['publisher', 'reader', 'outsider'].map(n => app.client(n)));
  const edit = await menu(owner, library);
  await createFolder(edit, folder, '#alpha');
  await edit.getByRole('button', { name: `Добавить материал в папку ${folder}` }).click();
  await edit.getByLabel('Название материала').fill(title);
  await edit.getByRole('combobox', { name: /^Формат/ }).selectOption('file');
  await edit.getByLabel('Файл до 10 МиБ').setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: bytes });
  await edit.getByLabel('Тип материала').fill('Инструкция');
  await edit.getByLabel('Описание').fill('Синтетический контрольный документ');
  await edit.getByLabel('Теги через запятую').fill('образец, квартал');
  await edit.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(edit.getByRole('link', { name: title })).toBeVisible();
  await createFolder(edit, common, 'global');
  await edit.getByRole('button', { name: `Добавить материал в папку ${common}` }).click();
  await edit.getByLabel('Название материала').fill('Публичная памятка');
  await edit.getByRole('combobox', { name: /^Формат/ }).selectOption('link');
  await edit.getByLabel('Адрес ссылки').fill('https://example.test/synthetic-handbook');
  await edit.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(edit.getByRole('link', { name: 'Публичная памятка' })).toBeVisible();

  const [inside, outside] = await Promise.all([menu(reader, library), menu(outsider, library)]);
  for (const panel of [inside, outside]) {
    await expect(panel.getByRole('link', { name: 'Публичная памятка' })).toHaveAttribute('href', 'https://example.test/synthetic-handbook');
    await expect(panel.getByRole('button', { name: /^(Новая папка|Добавить материал|Редактировать|Удалить)/ })).toHaveCount(0);
  }
  await expect(outside.getByRole('link', { name: title })).toHaveCount(0);
  await expect(outside.getByRole('heading', { name: new RegExp(folder) })).toHaveCount(0);
  await inside.getByRole('combobox', { name: 'Область' }).selectOption('#alpha');
  await inside.getByRole('searchbox', { name: 'Поиск по ресурсам' }).fill('КОНТРОЛЬНЫЙ');
  await inside.getByRole('button', { name: 'Фильтровать по тегу квартал' }).click();
  await expect(inside.getByRole('link', { name: 'Публичная памятка' })).toHaveCount(0);
  const link = inside.getByRole('link', { name: title, exact: true });
  await expect(link).toBeVisible();
  const href = await link.getAttribute('href');
  assert.match(href ?? '', /^\/api\/files\/[^/?#]+$/);
  const url = new URL(href!, app.origin).href;
  const [download] = await Promise.all([reader.page.waitForEvent('download'), link.click()]);
  assert.equal(await download.failure(), null); assert.equal(download.suggestedFilename(), fileName);
  const stream = await download.createReadStream(), chunks: Buffer[] = [];
  assert.ok(stream); for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), bytes, 'the actual browser download matches the exact uploaded bytes');
  await deniedDirectly(outsider, url);

  // Keep the copied URL unchanged. Moving the folder changes its audience, not its file ID.
  await edit.getByRole('button', { name: `Редактировать папку ${folder}` }).click();
  await edit.getByLabel('Кому доступна папка').selectOption('#beta');
  const [confirmation] = await Promise.all([
    owner.page.waitForEvent('dialog').then(async d => { const result = { type: d.type(), message: d.message() }; await d.accept(); return result; }),
    edit.getByRole('button', { name: 'Сохранить', exact: true }).click(),
  ]);
  assert.equal(confirmation.type, 'confirm'); assert.match(confirmation.message, /Бета/);
  await expect(edit.getByRole('heading', { name: new RegExp(`${folder}.*Бета`) })).toBeVisible();
  await deniedDirectly(reader, url);
  await outside.getByRole('button', { name: 'Закрыть окно' }).click();
  const updated = await menu(outsider, library);
  await expect(updated.getByRole('link', { name: title })).toHaveAttribute('href', href!);
  const allowed = await outsider.page.request.get(url);
  assert.equal(allowed.status(), 200); assert.deepEqual(await allowed.body(), bytes);
});
