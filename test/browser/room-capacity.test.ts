import test from 'node:test';
import assert from 'node:assert/strict';
import { expect, fixture, frame, group, openRoom, send, type Client } from './harness.ts';

// Derive membership only from the actual broker's acknowledgements, not sidebar entries.
function joinedAtBrowser(actor: Client) {
  const rooms = new Set<string>();
  for (const f of actor.frames) {
    if (f.type === 'ready') rooms.clear();
    if (!f.channel || f.nickname !== actor.nickname) continue;
    if (f.type === 'join') rooms.add(f.channel);
    if (f.type === 'part') rooms.delete(f.channel);
  }
  return rooms;
}

test('at the real 20-room limit a selected room gets a broker slot, its missed history and live messages', {timeout: 100_000}, async t => {
  const app = await fixture(t);
  const author = await app.client('publisher');
  const rooms = Array.from({length: 22}, (_,i) => {
    const n = String(i + 1).padStart(2,'0');
    return {channel:`#alpha-room-${n}`,name:`Комната отдела ${n}`};
  });
  for (const room of rooms) {
    const response = await author.page.request.post('/api/rooms', {headers:{origin:app.origin}, data:{...room,department:'#alpha',kind:'chat'}});
    assert.equal(response.status(),201,`Create fixture room ${room.channel}`);
  }
  const reader = await app.client('reader');
  await expect(group(reader,'Альфа').getByRole('button').filter({hasText:'Комната отдела'})).toHaveCount(rooms.length);
  await expect.poll(() => joinedAtBrowser(reader).size,{timeout:30_000,message:'20 broker-acknowledged active rooms'}).toBe(20);
  const target = rooms.find(r => !joinedAtBrowser(reader).has(r.channel));
  assert.ok(target,'there must be a visible but unsubscribed department room');
  await openRoom(author,'Альфа',target.name);
  await frame(author, f => f.type === 'join' && f.channel === target.channel && f.nickname === author.nickname);
  const earlier = 'До подключения читателя', live = 'После подключения читателя';
  await send(author,earlier);

  const mark = reader.frames.length;
  await openRoom(reader,'Альфа',target.name);
  await frame(reader, f => f.type === 'join' && f.channel === target.channel && f.nickname === reader.nickname, mark);
  const changes = reader.frames.slice(mark);
  const parted = changes.findIndex(f => f.type === 'part' && f.nickname === reader.nickname);
  const joined = changes.findIndex(f => f.type === 'join' && f.channel === target.channel && f.nickname === reader.nickname);
  assert.ok(parted >= 0 && parted < joined,'existing slot must be released before the selected room is joined');
  assert.equal(joinedAtBrowser(reader).size,20);
  assert.ok(!reader.frames.some(f => f.type === 'message' && f.text === earlier),'the earlier message was not delivered live to an unsubscribed reader');
  const log = reader.page.getByRole('log');
  await expect(log.getByText(earlier,{exact:true})).toBeVisible();
  await send(author,live);
  await frame(reader, f => f.type === 'message' && f.text === live, mark);
  await expect(log.getByText(live,{exact:true})).toBeVisible();
  await expect(log.getByText(earlier,{exact:true})).toHaveCount(1);
  await expect(log.getByText(live,{exact:true})).toHaveCount(1);
  assert.equal(reader.frames.filter(f => f.type === 'ready').length,1,'no reload or reconnect needed to switch rooms');
});
