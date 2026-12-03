import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { brokerBinary, freePort, sql, startApi, stop, testDatabase } from '../helpers.ts';

type Frame = {type:string; ids?:number[]; channel?:string; nickname?:string; target?:string; id?:number; code?:string};
function inbox(port:number,cookie:string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {origin:'http://127.0.0.1:3000',headers:{cookie}});
  const seen:Frame[] = [];
  ws.on('message', raw => { seen.push(JSON.parse(raw.toString())); ws.emit('frame'); });
  const wait = async (predicate:(f:Frame)=>boolean) => {
    const deadline = AbortSignal.timeout(6000);
    while (!seen.some(predicate)) await once(ws,'frame',{signal:deadline});
    return seen.find(predicate)!;
  };
  return {ws,seen,wait,send:(v:unknown)=>ws.send(JSON.stringify(v))};
}

test('new private channel, reads and reactions propagate across sockets without disclosing foreign messages', {timeout:30000}, async t=>{
  const temp=mkdtempSync(join(tmpdir(),'shifr-live-')); t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const key=join(temp,'not-a-legacy-store');
  const {PGDATABASE}=testDatabase(key);
  const port=await freePort(), token=randomBytes(32).toString('hex');
  const broker=spawn(brokerBinary,[],{env:{...process.env,BROKER_BIND:`127.0.0.1:${port}`,BROKER_TOKEN:token},stdio:'ignore'});
  t.after(()=>stop(broker));
  const app=await startApi({DATABASE_PATH:key,BROKER_TOKEN:token,BROKER_PORT:String(port)}); t.after(()=>app.close());
  function session(nickname:string, role:string) {
    const id=randomUUID(), raw=randomBytes(32).toString('hex'); const hash=createHash('sha256').update(raw).digest('hex');
    sql(PGDATABASE,`INSERT INTO users (id,nickname,salt,password_hash,created_at,role) VALUES ('${id}','${nickname}','test','unused',0,'${role}'); INSERT INTO sessions VALUES ('${hash}','${id}',${Date.now()+600000});`);
    return {id,cookie:'shifr_session='+raw};
  }
  const admin=session('organizer','admin').cookie, reader=session('reader','member'), outsider=session('outsider','member').cookie;
  async function req(cookie:string,path:string,body?:unknown) {
    return fetch(`http://127.0.0.1:${app.port}${path}`,{method:body===undefined?'GET':'POST',headers:{cookie,origin:'http://127.0.0.1:3000','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  }
  const createDept=await req(admin,'/api/admin/departments',{channel:'#design',name:'Дизайн',members:[reader.id]});
  assert.equal(createDept.status,201,await createDept.text());
  // Changing memberships deliberately revokes existing sessions; mint a fresh test session, not a bypass in the application.
  const memberRaw=randomBytes(32).toString('hex'), member='shifr_session='+memberRaw;
  sql(PGDATABASE,`INSERT INTO sessions VALUES ('${createHash('sha256').update(memberRaw).digest('hex')}','${reader.id}',${Date.now()+600000});`);
  const a=inbox(app.port,admin), b=inbox(app.port,member), c=inbox(app.port,outsider);
  t.after(()=>{ for (const s of [a,b,c]) s.ws.terminate(); });
  await Promise.all([a,b,c].map(s=>s.wait(f=>f.type==='ready')));
  const room='#design-news';
  const created=await req(admin,'/api/rooms',{channel:room,name:'Новости дизайна',department:'#design',kind:'channel'});
  assert.equal(created.status,201,await created.text());
  await b.wait(f=>f.type==='directory_changed');
  const list=await (await req(member,'/api/directory')).json();
  assert.equal(list.channels.find((r:{channel:string})=>r.channel===room)?.canWrite,false);
  assert.equal((await (await req(outsider,'/api/directory')).json()).channels.some((r:{channel:string})=>r.channel===room),false);
  for(const s of [a,b]) s.send({type:'join',channel:room});
  await Promise.all([[a,'organizer'],[b,'reader']].map(([s,name])=>(s as typeof a).wait(f=>f.type==='join'&&f.channel===room&&f.nickname===name)));
  b.send({type:'message',target:room,text:'Только чтение'}); await b.wait(f=>f.code==='FORBIDDEN');
  a.send({type:'message',target:room,text:'Обновление'});
  const msg=await b.wait(f=>f.type==='message'&&!!f.id); const id=msg.id!;
  const post=await req(member,'/api/messages/read',{ids:[id]}); assert.ok(post.ok,await post.text());
  await a.wait(f=>f.type==='activity_changed'&&!!f.ids?.includes(id));
  a.seen.length=0;
  const vote=await req(member,`/api/messages/${id}/reaction`,{emoji:'👍',active:true}); assert.ok(vote.ok,await vote.text());
  await a.wait(f=>f.type==='activity_changed'&&!!f.ids?.includes(id));
  const details=await (await req(admin,`/api/messages/${id}/activity`)).json();
  assert.equal(details.readers[0].nickname,'reader'); assert.ok(!Number.isNaN(Date.parse(details.readers[0].readAt)));
  assert.ok(details.reactions.find((r:{emoji:string})=>r.emoji==='👍').users.some((u:{nickname:string})=>u.nickname==='reader'));
  assert.ok([403,404].includes((await req(outsider,`/api/messages/${id}/activity`)).status));
  b.send({type:'message',target:'outsider',text:'Личное письмо'});
  const dm=(await c.wait(f=>f.type==='message' && f.target==='outsider')).id!;
  const dmRead=await req(outsider,'/api/messages/read',{ids:[dm]}); assert.ok(dmRead.ok,await dmRead.text());
  await b.wait(f=>f.type==='activity_changed'&&!!f.ids?.includes(dm));
  const adminDm=await req(admin,`/api/messages/${dm}/activity`);
  assert.ok([403,404].includes(adminDm.status), 'system admin is not a participant in this DM');
  // Use the *same* ordered API-change stream, not PONG (which is on an independent broker stream).
  const endA=a.seen.length, endC=c.seen.length;
  const barrier = await req(admin,'/api/rooms',{channel:'#public-marker',name:'Общая комната',department:null,kind:'chat'});
  assert.equal(barrier.status,201,await barrier.text());
  await Promise.all([a.wait(f=>f.type==='directory_changed'&&a.seen.indexOf(f)>=endA),c.wait(f=>f.type==='directory_changed'&&c.seen.indexOf(f)>=endC)]);
  assert.ok(!c.seen.some(f=>f.type==='activity_changed'&&f.ids?.includes(id)));
  assert.ok(!a.seen.some(f=>f.type==='activity_changed'&&f.ids?.includes(dm)));
  for (const s of [a,b,c]) s.ws.close();
});
