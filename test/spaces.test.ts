import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { apiBinary, brokerBinary, freePort, legacyDatabase, sql, startApi, stop, testConfig, testDatabase } from './helpers.ts';

const password = 'isolated-spaces-test-password';
async function fixture(t: TestContext, withBroker = false) {
  const dir = mkdtempSync(join(tmpdir(), 'shifr-spaces-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const seed = legacyDatabase(path);
  const ids: Record<string, string> = {}, cookies: Record<string, string> = {};
  for (const nick of ['admin', 'moderator', 'alice', 'bob', 'outsider']) {
    ids[nick] = seed.account(nick, password);
    cookies[nick] = seed.session(ids[nick], 600_000);
  }
  seed.db.exec(`ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'member';
    ALTER TABLE users ADD COLUMN department TEXT;
    CREATE TABLE departments(channel TEXT PRIMARY KEY, name TEXT);
    INSERT INTO departments VALUES('#alpha','Alpha'),('#beta','Beta');
    UPDATE users SET role='admin' WHERE nickname='admin';
    UPDATE users SET role='moderator' WHERE nickname='moderator';
    UPDATE users SET department='#alpha' WHERE nickname IN ('moderator','alice');
    UPDATE users SET department='#beta' WHERE nickname='bob'`);
  seed.db.close();
  const config = testConfig({databasePath: path});
  const overrides: NodeJS.ProcessEnv = {DATABASE_PATH:path};
  if (withBroker) {
    const port = await freePort(), token = randomBytes(32).toString('hex');
    const broker = spawn(brokerBinary, [], {env:{...process.env,BROKER_BIND:`127.0.0.1:${port}`,BROKER_TOKEN:token},stdio:'ignore'});
    t.after(() => stop(broker));
    // Bind the broker before startApi asks the OS for another ephemeral port.
    const deadline = Date.now() + 10_000;
    for (;;) {
      assert.equal(broker.exitCode, null, 'test broker exited before binding');
      const listening = await new Promise<boolean>(resolve => {
        const probe = createConnection(port,'127.0.0.1');
        probe.once('connect',() => { probe.destroy(); resolve(true); });
        probe.once('error',() => { probe.destroy(); resolve(false); });
      });
      if (listening) break;
      assert.ok(Date.now() < deadline, 'test broker did not bind');
      await delay(50);
    }
    overrides.BROKER_PORT = String(port); overrides.BROKER_TOKEN = token;
  }
  const app = await startApi(overrides);
  t.after(() => app.close());
  const req = async (url: string, cookie: string, body?: unknown) => {
    const binary = Buffer.isBuffer(body);
    const r = await fetch(`http://127.0.0.1:${app.port}${url}`, {method:body===undefined?'GET':'POST',
      headers:{cookie,origin:config.origins[0]!,'content-type':binary?'application/octet-stream':'application/json'},
      body:body===undefined?undefined:binary?new Uint8Array(body):JSON.stringify(body)});
    const text = await r.text();
    return {statusCode:r.status,headers:Object.fromEntries(r.headers),body:text,json:()=>JSON.parse(text)};
  };
  const login = async (nickname: string) => {
    const r = await req('/api/auth/login', '', {nickname, password});
    assert.equal(r.statusCode, 200, r.body);
    return r.headers['set-cookie']!.split(';')[0]!;
  };
  const query = (s: string) => sql(testDatabase(path).PGDATABASE, s);
  if (withBroker) {
    const ready = await req('/health/ready','');
    assert.equal(ready.statusCode, 200, `Rust API/broker readiness: ${ready.body}`);
  }
  return {ids, cookies, req, login, query, app, config};
}

test('user department arrays replace atomically; legacy and unrelated updates preserve other memberships', async t => {
  const {cookies, req, login} = await fixture(t);
  const created = await req('/api/admin/users', cookies.admin, {nickname:'multi', password, role:'member', departments:['#beta','#alpha']});
  assert.equal(created.statusCode, 201, created.body);
  const user = created.json().user;
  assert.deepEqual(user.departments, ['#alpha','#beta']);
  assert.equal(user.department, '#alpha');
  const adminRows = (await req('/api/admin/users', cookies.admin)).json().users;
  assert.deepEqual(adminRows.find((u: {id:string}) => u.id === user.id).departments, user.departments);
  const update = (fields: object) => req(`/api/admin/users/${user.id}`, cookies.admin, {role:'member', active:true, ...fields});
  for (const legacy of [{department:'#alpha'}, {department:null}, {}]) {
    const r = await update(legacy);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().user.departments, user.departments);
  }
  let cookie = await login('multi');
  assert.equal((await req('/api/history?target=%23alpha', cookie)).statusCode, 200);
  assert.equal((await req('/api/history?target=%23beta', cookie)).statusCode, 200);
  assert.equal((await update({departments:['#beta','#missing']})).statusCode, 400);
  assert.equal((await update({departments:null})).statusCode, 400);
  assert.deepEqual((await req('/api/auth/me', cookie)).json().user.departments, user.departments);
  const replaced = await update({departments:['#beta']});
  assert.deepEqual(replaced.json().user.departments, ['#beta']);
  assert.equal((await req('/api/auth/me', cookie)).statusCode, 401);
  cookie = await login('multi');
  assert.equal((await req('/api/history?target=%23alpha', cookie)).statusCode, 403);
  assert.equal((await req('/api/history?target=%23beta', cookie)).statusCode, 200);
  assert.deepEqual((await update({department:'#alpha'})).json().user.departments, ['#alpha']);
  assert.deepEqual((await update({departments:[]})).json().user.departments, []);
});

test('department member replacement revokes only the changed users and preserves their other departments', async t => {
  const {ids, cookies, req, login} = await fixture(t);
  const base = '/api/admin/departments';
  const dept = `${base}/%23team`;
  const me = (cookie: string) => req('/api/auth/me', cookie);
  const created = await req(base, cookies.admin, {channel:'#team', name:'Team', members:[ids.alice, ids.bob]});
  assert.equal(created.statusCode, 201, created.body);
  assert.equal((await me(cookies.alice)).statusCode, 401);
  assert.equal((await me(cookies.bob)).statusCode, 401);
  assert.equal((await me(cookies.moderator)).statusCode, 200);
  const alice = await login('alice'), bob = await login('bob');
  assert.deepEqual((await me(alice)).json().user.departments, ['#alpha','#team']);
  assert.equal((await req(dept, cookies.moderator, {name:'Wrong', members:[]})).statusCode, 403);
  assert.equal((await req(dept, cookies.admin, {name:'Wrong', members:[ids.alice, 'not-a-user']})).statusCode, 400);
  assert.equal((await me(bob)).statusCode, 200);
  const same = await req(dept, cookies.admin, {name:'Renamed team', members:[ids.bob,ids.alice]});
  assert.equal(same.statusCode, 200, same.body);
  assert.equal((await me(alice)).statusCode, 200);
  const list = (await req('/api/directory', bob)).json();
  assert.equal(list.channels.find((r: {channel:string}) => r.channel === '#team').name, 'Renamed team');
  assert.equal(list.departments.find((d: {channel:string}) => d.channel === '#team').name, 'Renamed team');
  const changed = await req(dept, cookies.admin, {name:'Renamed team', members:[ids.bob,ids.outsider]});
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal((await me(alice)).statusCode, 401);
  assert.equal((await me(cookies.outsider)).statusCode, 401);
  assert.deepEqual((await me(bob)).json().user.departments, ['#beta','#team']);
  const fresh = await login('alice');
  assert.deepEqual((await me(fresh)).json().user.departments, ['#alpha']);
  assert.equal((await req('/api/history?target=%23team', fresh)).statusCode, 403);
  assert.equal((await req('/api/history?target=%23team', await login('outsider'))).statusCode, 200);
  assert.equal((await req(dept, cookies.admin, {name:'Empty team', members:[]})).statusCode, 200);
  assert.equal((await me(bob)).statusCode, 401);
});

test('room creation, discovery and publishing agree for global, department and creator scopes', async t => {
  const {ids, cookies, req, login} = await fixture(t);
  const room = (who: string, channel: string, kind: string, department: string | null) =>
    req('/api/rooms', who, {channel, name:`Name ${channel}`, kind, department});
  const dir = async (who: string) => (await req('/api/directory', who)).json();
  const history = (who: string, target: string) => req(`/api/history?target=${encodeURIComponent(target)}`, who);
  const create = await room(cookies.moderator, '#team-feed', 'channel', '#alpha');
  assert.equal(create.statusCode, 201, create.body);
  assert.equal((await room(cookies.moderator, '#global-feed', 'channel', null)).statusCode, 201);
  assert.equal((await room(cookies.admin, '#open-chat', 'chat', null)).statusCode, 201);
  assert.equal((await room(cookies.admin, '#team-chat', 'chat', '#alpha')).statusCode, 201);
  assert.equal((await room(cookies.admin, '#other-feed', 'channel', '#beta')).statusCode, 201);
  assert.equal((await room(cookies.moderator, '#intruder', 'channel', '#beta')).statusCode, 403);
  assert.equal((await room(cookies.alice, '#intruder', 'chat', null)).statusCode, 403);
  assert.equal((await room(cookies.admin, '#missing-scope', 'chat', '#missing')).statusCode, 400);
  assert.equal((await room(cookies.admin, '#open-chat', 'channel', '#alpha')).statusCode, 409);
  assert.equal((await room(cookies.admin, '#alpha', 'chat', null)).statusCode, 409);
  assert.equal((await req('/api/admin/departments', cookies.admin, {channel:'#open-chat',name:'Collision'})).statusCode, 409);
  assert.equal((await room(cookies.admin, '#general', 'channel', null)).statusCode, 409);
  assert.equal((await room(cookies.admin, '#unsafe', 'other', null)).statusCode, 400);
  assert.equal((await req('/api/rooms', cookies.admin, {channel:'#unsafe',name:'Missing scope',kind:'chat'})).statusCode, 400);
  assert.equal((await history(cookies.admin, '#unlisted')).statusCode, 403);
  const lookup = (entries: {channel:string,kind:string,department:string|null,canWrite:boolean}[], name: string) =>
    entries.find(r => r.channel === name);
  const member = await dir(cookies.alice), outsider = await dir(cookies.outsider), mod = await dir(cookies.moderator), admin = await dir(cookies.admin);
  assert.deepEqual(member.departments.map((d:{channel:string}) => d.channel), ['#alpha']);
  assert.deepEqual(outsider.departments, []);
  assert.equal(lookup(member.channels, '#team-feed')?.kind, 'channel');
  assert.equal(lookup(member.channels, '#team-feed')?.department, '#alpha');
  assert.equal(lookup(member.channels, '#team-feed')?.canWrite, false);
  assert.equal(lookup(member.channels, '#team-chat')?.canWrite, true);
  assert.equal(lookup(member.channels, '#announcements')?.canWrite, false);
  assert.equal(lookup(outsider.channels, '#global-feed')?.canWrite, false);
  assert.equal(lookup(outsider.channels, '#open-chat')?.canWrite, true);
  assert.equal(lookup(outsider.channels, '#team-feed'), undefined);
  assert.equal(lookup(mod.channels, '#other-feed'), undefined);
  assert.equal(lookup(mod.channels, '#global-feed')?.canWrite, true);
  assert.equal(lookup(admin.channels, '#other-feed')?.canWrite, true);
  assert.equal((await history(cookies.alice, '#team-feed')).statusCode, 200);
  assert.equal((await history(cookies.outsider, '#team-feed')).statusCode, 403);
  const edit = (departments: string[]) => req(`/api/admin/users/${ids.moderator}`, cookies.admin, {role:'member', active:true, departments});
  assert.equal((await edit(['#alpha'])).statusCode, 200);
  const exMod = await login('moderator');
  assert.equal(lookup((await dir(exMod)).channels, '#team-feed')?.canWrite, true, 'readable channel creator');
  assert.equal(lookup((await dir(exMod)).channels, '#announcements')?.canWrite, false);
  assert.equal((await edit([])).statusCode, 200);
  const unscopedCreator = await login('moderator');
  assert.equal((await history(unscopedCreator, '#team-feed')).statusCode, 403, 'creator does not override read scope');
  assert.equal(lookup((await dir(unscopedCreator)).channels, '#global-feed')?.canWrite, true);
});

test('department ID aliases match canonical fields, reject conflicts, and grant a secondary department room', async t => {
  const {cookies,req,login} = await fixture(t);
  const create = (channel: string, scope: object) => req('/api/rooms', cookies.admin, {channel,name:'Alias room',kind:'chat',...scope});
  const room = await create('#secondary', {department_id:'#beta'});
  assert.equal(room.statusCode, 201, room.body);
  assert.equal(room.json().department, '#beta');
  assert.equal(room.json().department_id, undefined);
  assert.equal((await create('#global-alias', {department_id:null})).statusCode, 201);
  assert.equal((await create('#same-scope', {department_id:'#alpha',department:'#alpha'})).statusCode, 201);
  assert.equal((await create('#ambiguous', {department_id:'#beta',department:null})).statusCode, 400);
  assert.equal((await req('/api/history?target=%23ambiguous', cookies.admin)).statusCode, 403);
  const user = await req('/api/admin/users', cookies.admin, {nickname:'dual',password,role:'member',department_ids:['#alpha','#beta']});
  assert.equal(user.statusCode, 201, user.body);
  assert.deepEqual(user.json().user.departments, ['#alpha','#beta']);
  assert.equal(user.json().user.department_ids, undefined);
  const update = (fields: object) => req(`/api/admin/users/${user.json().user.id}`, cookies.admin, {role:'member',active:true,...fields});
  const same = await update({departments:['#beta','#alpha'],department_ids:['#alpha','#beta']});
  assert.equal(same.statusCode, 200, same.body);
  const cookie = await login('dual');
  const directory = (await req('/api/directory',cookie)).json();
  assert.ok(directory.channels.some((r: {channel:string,canWrite:boolean}) => r.channel === '#secondary' && r.canWrite));
  assert.equal((await req('/api/history?target=%23secondary',cookie)).statusCode, 200);
  assert.equal((await req('/api/files?scope=chat&target=%23secondary&name=x',cookie,Buffer.from('x'))).statusCode, 201);
  assert.equal((await update({departments:['#alpha'],department_ids:['#beta']})).statusCode, 400);
  assert.deepEqual((await req('/api/auth/me',cookie)).json().user.departments, ['#alpha','#beta']);
  assert.equal((await update({department_ids:['#alpha']})).statusCode, 200);
  assert.equal((await req('/api/auth/me',cookie)).statusCode, 401);
  assert.equal((await req('/api/history?target=%23secondary',await login('dual'))).statusCode, 403);
});

type Frame = {type:string, nickname?:string, target?:string, channel?:string, code?:string, attachment?:{id:string}};
function socket(t: TestContext, port: number, cookie: string, label: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {origin:'http://127.0.0.1:3000',headers:{cookie}});
  t.after(() => ws.terminate());
  const frames: Frame[] = [];
  let closed = '';
  ws.on('message', data => { frames.push(JSON.parse(data.toString())); ws.emit('frame'); });
  ws.on('close', (code,reason) => { closed = `closed ${code} ${reason.toString()}`; ws.emit('frame'); });
  ws.on('error', error => { closed = error.message; ws.emit('frame'); });
  const diagnostic = (event: string) => `${label} waiting for ${event}; ${closed || 'open'}; frames: ${frames.map(f => f.code || [f.type,f.target || f.channel].filter(Boolean).join(':')).join(', ')}`;
  const wait = async (test: (f: Frame) => boolean) => {
    const signal = AbortSignal.timeout(8000);
    while (!frames.some(test)) {
      if (closed || frames.some(f => f.type === 'error')) throw new Error(diagnostic(test.toString()));
      try { await once(ws, 'frame', {signal}); } catch (e) { throw new Error(diagnostic(test.toString()), {cause:e}); }
    }
    return frames.splice(frames.findIndex(test), 1)[0]!;
  };
  const waitClosed = async () => {
    if (ws.readyState === WebSocket.CLOSED) return;
    try { await once(ws,'close',{signal:AbortSignal.timeout(8000)}); } catch (e) { throw new Error(diagnostic('revocation'), {cause:e}); }
  };
  return {ws, wait, waitClosed, send:(b: unknown) => ws.send(JSON.stringify(b))};
}

test('live room files, DMs and pending uploads keep their scopes; editing a department disconnects its revoked sockets', {timeout:30000}, async t => {
  const {ids,cookies,req,login,app} = await fixture(t, true);
  const channel = '#file-feed';
  const created = await req('/api/rooms', cookies.admin, {channel,name:'Staff feed',kind:'channel',department:'#alpha'});
  assert.equal(created.statusCode, 201, created.body);
  const mod = socket(t, app.port, cookies.moderator, 'moderator'), alice = socket(t, app.port, cookies.alice, 'alice'), bob = socket(t, app.port, cookies.bob, 'bob');
  await Promise.all([mod,alice,bob].map(s => s.wait(f => f.type === 'ready')));
  for (const [s,nick] of [[mod,'moderator'],[alice,'alice']] as const) {
    s.send({type:'join',channel});
    await s.wait(f => f.type === 'join' && f.channel === channel && f.nickname === nick);
  }
  const upload = (who: string, dest: string) => req(`/api/files?scope=chat&target=${encodeURIComponent(dest)}&name=doc.txt`, who, Buffer.from('test document'));
  const file = (id: string, who: string) => req(`/api/files/${id}`, who);
  assert.equal((await upload(cookies.alice,channel)).statusCode, 403);
  assert.equal((await upload(cookies.bob,channel)).statusCode, 403);
  alice.send({type:'message',target:channel,text:'read only'});
  await alice.wait(f => f.code === 'FORBIDDEN');
  const uploaded = await upload(cookies.moderator,channel);
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const linked = uploaded.json().file.id;
  assert.equal((await file(linked,cookies.alice)).statusCode, 404, 'not published yet');
  mod.send({type:'message',target:channel,text:'report',attachmentId:linked});
  await Promise.all([mod,alice].map(s => s.wait(f => f.type === 'message' && f.attachment?.id === linked)));
  assert.equal((await file(linked,cookies.alice)).body, 'test document');
  assert.equal((await file(linked,cookies.bob)).statusCode, 404);
  const dm = (await upload(cookies.moderator,'bob')).json().file.id;
  mod.send({type:'message',target:'bob',text:'private document',attachmentId:dm});
  await Promise.all([mod,bob].map(s => s.wait(f => f.type === 'message' && f.attachment?.id === dm)));
  assert.equal((await file(dm,cookies.bob)).body, 'test document');
  assert.equal((await file(dm,cookies.alice)).statusCode, 404);
  assert.equal((await file(dm,cookies.admin)).statusCode, 404);
  assert.deepEqual((await req('/api/history?target=bob',cookies.admin)).json().messages, []);
  const pending = (await upload(cookies.moderator,channel)).json().file.id;
  assert.equal((await file(pending,cookies.moderator)).statusCode, 200);
  const stale = await req('/api/admin/departments/%23alpha',cookies.admin,{name:'Not committed',members:[],expectedMembers:[]});
  assert.equal(stale.statusCode, 409, stale.body);
  for (const peer of [alice,mod]) peer.send({type:'ping'});
  await Promise.all([alice,mod].map(peer => peer.wait(f => f.type === 'pong')));
  const edit = await req('/api/admin/departments/%23alpha',cookies.admin,{name:'Alpha',members:[],expectedMembers:[ids.alice,ids.moderator]});
  assert.equal(edit.statusCode, 200, edit.body);
  await Promise.all([alice.waitClosed(), mod.waitClosed()]);
  assert.equal((await req('/api/auth/me',cookies.moderator)).statusCode, 401);
  bob.send({type:'ping'}); await bob.wait(f => f.type === 'pong');
  const fresh = await login('moderator');
  assert.equal((await file(pending,fresh)).statusCode, 404, 'pending owner lost read access');
  assert.equal((await file(linked,fresh)).statusCode, 404);
  assert.equal((await upload(fresh,channel)).statusCode, 403);
  assert.equal((await file(dm,fresh)).body, 'test document');
  assert.equal((await req(`/api/admin/users/${ids.bob}`, cookies.admin, {role:'member',active:false,departments:['#beta']})).statusCode, 200);
  assert.equal((await upload(fresh,'bob')).statusCode, 403);
  assert.equal((await req('/api/history?target=bob',fresh)).json().messages[0].attachment.id, dm);
  assert.equal((await req('/api/history?target=moderator',fresh)).statusCode, 403);
  assert.equal((await req('/api/history?target=missing',fresh)).statusCode, 403);
});

test('two admins cannot overwrite membership changes made from the other editor', {timeout:30000}, async t => {
  const {cookies,ids,req,login,query} = await fixture(t);
  assert.equal((await req('/api/admin/users',cookies.admin,{nickname:'admin_two',password,role:'admin',departments:[]})).statusCode, 201);
  const second = await login('admin_two');
  const update = (who: string, id: string, fields: object) => req(`/api/admin/users/${id}`,who,{role:'member',active:true,...fields});
  const roster = (who: string, channel: string, fields: object) => req(`/api/admin/departments/${encodeURIComponent(channel)}`,who,fields);
  const before = (await req('/api/admin/users',cookies.admin)).json().users as {id:string,departments:string[]}[];
  const alphaBefore = before.filter(u => u.departments.includes('#alpha')).map(u => u.id);
  const aliceBefore = before.find(u => u.id === ids.alice)!.departments;
  const firstWrite = await update(second,ids.bob,{departments:['#beta','#alpha']});
  assert.equal(firstWrite.statusCode, 200, firstWrite.body);
  const freshBob = await login('bob');
  const auditCount = () => query("SELECT count(*) FROM audit WHERE action IN ('user.update','department.update')");
  const auditBeforeRoster = auditCount();
  const staleRoster = await roster(cookies.admin,'#alpha',{name:'Not committed',members:[],expectedMembers:alphaBefore});
  assert.equal(staleRoster.statusCode, 409, staleRoster.body);
  assert.equal(staleRoster.json().error, 'STALE_MEMBERSHIP');
  assert.equal(auditCount(),auditBeforeRoster);
  assert.deepEqual((await req('/api/auth/me',freshBob)).json().user.departments, ['#alpha','#beta']);
  assert.equal((await req('/api/auth/me',cookies.alice)).statusCode, 200);
  assert.equal((await req('/api/directory',freshBob)).json().departments.find((d:{channel:string}) => d.channel === '#alpha').name, 'Alpha');
  const nowAlpha = [ids.bob,...alphaBefore].reverse();
  assert.equal((await roster(second,'#alpha',{name:'Alpha',members:[ids.bob,ids.moderator],expectedMembers:nowAlpha})).statusCode, 200);
  const freshAlice = await login('alice');
  const auditBeforeUser = auditCount();
  const staleUser = await update(cookies.admin,ids.alice,{role:'moderator',active:false,departments:['#beta'],expectedDepartments:aliceBefore});
  assert.equal(staleUser.statusCode, 409, staleUser.body);
  assert.equal(staleUser.json().error, 'STALE_MEMBERSHIP');
  assert.equal(auditCount(),auditBeforeUser);
  const unchanged = (await req('/api/auth/me',freshAlice)).json().user;
  assert.deepEqual(unchanged.departments, []); assert.equal(unchanged.role,'member'); assert.equal(unchanged.active,1);
  const rename = await roster(cookies.admin,'#alpha',{name:'Only a rename'});
  assert.equal(rename.statusCode, 200, rename.body);
  assert.deepEqual(rename.json().members.sort(), [ids.bob,ids.moderator].sort());
  assert.equal((await req('/api/auth/me',freshBob)).statusCode, 200);
  assert.equal((await roster(cookies.admin,'#alpha',{name:'No change',expectedMembers:[]})).json().error, 'STALE_MEMBERSHIP');
  assert.equal((await update(second,ids.bob,{departments:['#alpha','#beta'],expectedDepartments:['#beta','#alpha','#alpha']})).statusCode, 200);

  // Both edits have the same valid starting snapshot. Whichever editor locks
  // first wins; the second cannot silently pass after the first commit.
  assert.equal((await req('/api/admin/departments',cookies.admin,{channel:'#race',name:'Race'})).statusCode, 201);
  for (const add of [true,false,true]) {
    const responses = await Promise.all([
      roster(cookies.admin,'#race',{name:'Race',members:add?[ids.outsider]:[],expectedMembers:add?[]:[ids.outsider]}),
      update(second,ids.outsider,{departments:add?['#race']:[],expectedDepartments:add?[]:['#race']}),
    ]);
    assert.deepEqual(responses.map(r => r.statusCode).sort(), [200,409], responses.map(r => r.body).join('; '));
    assert.equal(responses.find(r => r.statusCode === 409)!.json().error, 'STALE_MEMBERSHIP');
  }
  assert.deepEqual((await req('/api/auth/me',await login('outsider'))).json().user.departments, ['#race']);
});

test('new room and department slugs cannot repurpose unclassified historical room conversations', async t => {
  const {ids,cookies,req,query} = await fixture(t);
  query(`INSERT INTO messages(sender,target,text,time) VALUES ('${ids.alice}','#retired','historical','old')`);
  assert.equal((await req('/api/history?target=%23retired',cookies.outsider)).statusCode, 403);
  const room = await req('/api/rooms',cookies.admin,{channel:'#retired',name:'New global room',department:null,kind:'chat'});
  assert.equal(room.statusCode, 409, 'an orphan room has no known audience');
  const dept = await req('/api/admin/departments',cookies.admin,{channel:'#retired',name:'New department'});
  assert.equal(dept.statusCode, 409);
  assert.equal(query("SELECT count(*) FROM departments WHERE channel='#retired'"), '0');
  assert.equal(query("SELECT text FROM messages WHERE target='#retired'"), 'historical');
  query(`INSERT INTO files(id,owner,scope,target,name,size,content,created_at)
         VALUES ('orphan-test-file','${ids.alice}','chat','#retired-files','old',0,''::bytea,0)`);
  assert.equal((await req('/api/rooms',cookies.admin,{channel:'#retired-files',name:'New chat',department:null,kind:'chat'})).statusCode, 409);
});

test('an unrecognized persisted role cannot authenticate or reuse a session for uploads', async t => {
  const {cookies,req,query} = await fixture(t);
  query("UPDATE users SET role='unrecognized' WHERE nickname='outsider'");
  const login = await req('/api/auth/login', '', {nickname:'outsider',password});
  assert.equal(login.statusCode, 401, 'unknown roles must not get credentials');
  assert.equal((await req('/api/directory', cookies.outsider)).statusCode, 401);
  assert.equal((await req('/api/files?scope=chat&target=%23general&name=x',cookies.outsider,Buffer.from('x'))).statusCode, 401);
});

// testDatabase only operates on the disposable shifr-pg-test-* cluster.
test('spaces migrate after the SQLite import and never regrant a removed membership on restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shifr-spaces-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const seed = legacyDatabase(path);
  const owner = seed.account('owner', 'migration-only-password');
  seed.db.exec(`ALTER TABLE users ADD COLUMN department TEXT;
    CREATE TABLE departments(channel TEXT PRIMARY KEY, name TEXT);
    INSERT INTO departments VALUES('#old', 'Old department');
    UPDATE users SET department='#old';
    CREATE TABLE messages(id INTEGER PRIMARY KEY, sender TEXT, recipient TEXT, target TEXT, text TEXT, time TEXT, file_id TEXT)`);
  seed.db.prepare("INSERT INTO messages VALUES(71,?,NULL,'#old','unchanged text','legacy-time',NULL)").run(owner);
  seed.db.close();
  const env = testDatabase(path);
  const query = (s: string) => sql(env.PGDATABASE, s);
  const migrate = (legacy: string) => {
    const r = spawnSync(apiBinary, ['migrate'], { env: { ...process.env, ...env, LEGACY_SQLITE_PATH: legacy }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  };
  // An installation may initialize its empty PostgreSQL database before a snapshot is supplied.
  migrate('');
  migrate(path);
  assert.equal(query("SELECT to_regclass('user_departments') IS NOT NULL"), 't', 'missing membership migration');
  assert.equal(query('SELECT user_id,department FROM user_departments'), `${owner}|#old`);
  assert.equal(query('SELECT channel,kind,department FROM rooms ORDER BY channel'), '#announcements|channel|\n#general|chat|\n#old|chat|#old');
  assert.equal(query('SELECT id,sender,target,text,time FROM messages'), `71|${owner}|#old|unchanged text|legacy-time`);
  query('DELETE FROM user_departments');
  migrate(path);
  assert.equal(query('SELECT count(*) FROM user_departments'), '0');
  assert.equal(query('SELECT count(*) FROM rooms'), '3');
  assert.equal(query('SELECT count(*) FROM messages'), '1');
});
