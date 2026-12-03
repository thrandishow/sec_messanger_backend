import test from 'node:test';
import assert from 'node:assert/strict';
import { expect, fixture, frame, send } from './harness.ts';

test('exported Next app logs in two browsers and delivers a persisted broker message', { timeout: 45_000 }, async t => {
  const app = await fixture(t);
  const [sender, recipient] = await Promise.all(['publisher', 'reader'].map(name => app.client(name)));
  for (const actor of [sender, recipient]) {
    await frame(actor, e => e.type === 'join' && e.channel === '#general' && e.nickname === actor.nickname);
  }
  const text = 'Проверка соединения через браузер';
  await send(sender, text);
  const event = await frame(recipient, e => e.type === 'message' && e.from === 'publisher' && e.text === text);
  await expect(recipient.page.getByRole('log').getByText(text, { exact: true })).toBeVisible();
  const result = await recipient.page.request.get('/api/history?target=%23general');
  assert.equal(result.status(), 200);
  const { messages } = await result.json();
  assert.ok(messages.some((m: { id: number; text: string }) => m.id === event.id && m.text === text));
});
