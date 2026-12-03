/// <reference types="node" />
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Locator } from 'playwright';
import { expect, fixture, menu, type Client } from './harness.ts';

const library = 'Полезные ресурсы', root = '/api/resources';
const link = 'https://example.test/fixture-guide';
type Folder = { id: string; name: string; department: string | null; revision: number };
type Item = { id: string; folderId: string; title: string; file: { id: string } | null; revision: number };
type Catalog = { folders: Folder[]; items: Item[] };
const button = (panel: Locator, name: string) => panel.getByRole('button', { name, exact: true });

async function twoEditors(t: TestContext, department: string | null) {
  const app = await fixture(t);
  const [writer, stale] = await Promise.all([app.client('publisher'), app.client('editor')]);
  const seed = await writer.page.request.post(`${root}/folders`, {
    headers: { origin: app.origin }, data: { name: 'Учебные материалы', department, position: 0 },
  });
  assert.equal(seed.status(), 201, await seed.text());
  const { folder }: { folder: Folder } = await seed.json();
  return { writer, stale, folder };
}

// Capture the same catalogue response that populated this editor, not a later GET.
async function openSnapshot(actor: Client, folderId: string) {
  const [response, panel] = await Promise.all([
    actor.page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === root),
    menu(actor, library),
  ]);
  assert.equal(response.status(), 200);
  const { folders, items }: Catalog = await response.json();
  const folder = folders.find(f => f.id === folderId);
  assert.ok(folder, 'The editor saw the fixture folder');
  return { panel, folder, items };
}

// Observe the form's own POST. Never inject a token, refresh the form or retry a save.
async function save(panel: Locator, path: string) {
  const [response] = await Promise.all([
    panel.page().waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === path),
    button(panel, 'Сохранить').click(),
  ]);
  return response;
}

async function rejectStaleSave(panel: Locator, path: string, original: Record<string, number>) {
  const response = await save(panel, path);
  assert.equal(response.status(), 409, `The outdated form must be rejected: ${await response.text()}`);
  assert.equal((await response.json()).error, 'STALE_RESOURCE');
  const submitted = response.request().postDataJSON();
  for (const [field, revision] of Object.entries(original)) {
    assert.ok(Number.isSafeInteger(revision), `The original snapshot must have an integer ${field}`);
    assert.equal(submitted[field], revision, `${field} must describe the version the editor saw`);
  }
  const alert = panel.getByRole('alert');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText(/устар|друг(?:ой|им) (?:редактор|пользовател)|уже измен/i);
  await expect(alert).toContainText(/обнов|перезагруз|откро|открой|заново|снова|актуальн/i);
}

async function changeAudience(panel: Locator, folder: Folder, scope: string) {
  await button(panel, `Редактировать папку ${folder.name}`).click();
  await panel.getByLabel('Кому доступна папка').selectOption(scope);
  const [, response] = await Promise.all([
    panel.page().waitForEvent('dialog').then(d => d.accept()),
    save(panel, `${root}/folders/${folder.id}`),
  ]);
  assert.equal(response.status(), 200, await response.text());
  const { folder: saved }: { folder: Folder } = await response.json();
  assert.equal(saved.department, scope === 'global' ? null : scope);
  return saved;
}

async function newLink(panel: Locator, folder: Folder, title: string) {
  await button(panel, 'Добавить материал').click();
  await panel.getByRole('combobox', { name: 'Папка', exact: true }).selectOption(folder.id);
  await panel.getByLabel('Название материала').fill(title);
  await panel.getByLabel('Адрес ссылки').fill(link);
}

async function catalog(actor: Client) {
  const response = await actor.page.request.get(root);
  assert.equal(response.status(), 200);
  return await response.json() as Catalog;
}

test('an outdated folder rename cannot restore the organization-wide audience', { timeout: 60_000 }, async t => {
  const { writer, stale, folder } = await twoEditors(t, null);
  const [now, { panel: before, folder: original }] = await Promise.all([menu(writer, library), openSnapshot(stale, folder.id)]);
  await button(before, `Редактировать папку ${folder.name}`).click();
  await expect(before.getByLabel('Кому доступна папка')).toHaveValue('global');
  await before.getByLabel('Название папки').fill('Другое название');
  const committed = await changeAudience(now, folder, '#alpha'); // Both editors still have access.

  await rejectStaleSave(before, `${root}/folders/${folder.id}`, { expectedRevision: original.revision });
  assert.equal(committed.name, folder.name);
  assert.deepEqual((await catalog(writer)).folders.find(f => f.id === folder.id), committed);
});

test('an open new-item form cannot publish after its selected folder changes audience', { timeout: 60_000 }, async t => {
  const { writer, stale, folder } = await twoEditors(t, '#alpha');
  const [now, { panel: before, folder: original }] = await Promise.all([menu(writer, library), openSnapshot(stale, folder.id)]);
  await newLink(before, folder, 'Памятка только для отдела');
  await expect(before.getByText('Кому доступен материал: Альфа')).toBeVisible();
  const committed = await changeAudience(now, folder, 'global');

  await rejectStaleSave(before, `${root}/items`, { expectedFolderRevision: original.revision });
  const saved = await catalog(writer);
  assert.deepEqual(saved.folders.find(f => f.id === folder.id), committed);
  assert.deepEqual(saved.items.filter(i => i.folderId === folder.id), []);
});

test('saving just a title from an outdated link form leaves the replacement file intact', { timeout: 60_000 }, async t => {
  const { writer, stale, folder } = await twoEditors(t, '#alpha');
  const now = await menu(writer, library), title = 'Памятка';
  await newLink(now, folder, title);
  const seed = await save(now, `${root}/items`);
  assert.equal(seed.status(), 201, await seed.text());
  const { item }: { item: Item } = await seed.json();
  // Advance the parent independently: an item revision is not its folder's revision.
  await changeAudience(now, folder, 'global');
  const { panel: before, folder: originalFolder, items } = await openSnapshot(stale, folder.id);
  const originalItem = items.find(i => i.id === item.id);
  assert.ok(originalItem, 'The editor saw the fixture link');
  const path = `${root}/items/${item.id}`;
  await Promise.all([now, before].map(panel => button(panel, `Редактировать материал ${title}`).click()));
  await expect(before.getByLabel('Адрес ссылки')).toHaveValue(link);
  await before.getByLabel('Название материала').fill('Новая редакция заголовка');

  const bytes = Buffer.from('Replacement from the other resource editor.\n');
  await now.getByRole('combobox', { name: 'Формат', exact: true }).selectOption('file');
  await now.getByLabel('Файл до 10 МиБ').setInputFiles({ name: 'replacement.txt', mimeType: 'text/plain', buffer: bytes });
  const replacement = await save(now, path);
  assert.equal(replacement.status(), 200, await replacement.text());
  const { item: committed }: { item: Item } = await replacement.json();
  assert.ok(committed.file?.id);
  const download = `/api/files/${encodeURIComponent(committed.file.id)}`;
  await expect(now.getByRole('link', { name: title, exact: true })).toHaveAttribute('href', download);

  await rejectStaleSave(before, path, { expectedRevision: originalItem.revision, expectedFolderRevision: originalFolder.revision });
  assert.deepEqual((await catalog(stale)).items.find(i => i.id === item.id), committed);
  const file = await stale.page.request.get(download);
  assert.equal(file.status(), 200);
  assert.deepEqual(await file.body(), bytes);
});
