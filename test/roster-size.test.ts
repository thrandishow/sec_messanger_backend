import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, testConfig, testDatabase, sql } from './helpers.ts';

test('department editor can save a real roster larger than the normal 4 KiB command limit', async t => {
  const dir=mkdtempSync(join(tmpdir(),'shifr-roster-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=join(dir,'unused'), pg=testDatabase(source).PGDATABASE;
  const config=testConfig({databasePath:source}); const app=await buildApp(config); t.after(()=>app.close());
  const secret=randomBytes(32).toString('hex'), hash=createHash('sha256').update(secret).digest('hex');
  sql(pg,`INSERT INTO users (id,nickname,salt,password_hash,created_at,role) VALUES ('admin','admin','test','unused',0,'admin');
    INSERT INTO sessions VALUES ('${hash}','admin',${Date.now()+60000});
    INSERT INTO users (id,nickname,salt,password_hash,created_at) SELECT gen_random_uuid()::text, 'staff'||n, 'test','unused',0 FROM generate_series(1,120) n`);
  const members=sql(pg,"SELECT id FROM users WHERE role='member' ORDER BY id").split('\n');
  const response=await app.inject({method:'POST',url:'/api/admin/departments',headers:{cookie:'shifr_session='+secret,origin:config.origins[0]!},payload:{name:'Служба',channel:'#service',members}});
  assert.equal(response.statusCode,201,response.body);
  assert.equal(sql(pg,"SELECT count(*) FROM user_departments WHERE department='#service'"), String(members.length));
});
