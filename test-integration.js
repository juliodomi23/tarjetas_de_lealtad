const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const dir = mkdtempSync(path.join(tmpdir(), 'aurum-integration-'));
const file = path.join(dir, 'test.db');
const port = 3996;
const redirect_uri = 'http://localhost:3107/api/lealtad/callback';
const child = spawn(process.execPath, ['server.js'], {env:{...process.env,PORT:String(port),DB_FILE:file,ADMIN_PASS:'owner',SUPER_PASS:'super-test',DEFAULT_SLUG:'seed',AURUM_INTEGRATION_SECRET:'integration-test',CRM_ORIGINS:'http://localhost:3107'},stdio:['ignore','pipe','inherit']});
const req = async (route, body, auth, method='POST') => {
 const r = await fetch('http://127.0.0.1:'+port+route, {method,headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+auth}:{})},body:body?JSON.stringify(body):undefined});
 return {status:r.status,data:await r.json()};
};
(async () => {
 try {
  await new Promise((resolve,reject) => {
   const timer=setTimeout(()=>reject(Error('El servidor no arrancó')),15000);
   child.stdout.on('data',data=>{if(String(data).includes('http://localhost')) {clearTimeout(timer);resolve();}});
   child.once('exit',code=>{clearTimeout(timer);reject(Error('Servidor terminó '+code));});
  });
  const authorize = async (uri=redirect_uri) => req('/api/integration/authorize',{slug:'seed',clave:'owner',state:'a'.repeat(64),redirect_uri:uri});
  assert.equal((await authorize('https://evil.test/callback')).status,400);
  let result=await authorize(); assert.equal(result.status,200);
  const code=new URL(result.data.url).searchParams.get('code');
  assert.equal((await req('/api/integration/token',{code,redirect_uri},'wrong-secret')).status,401);
  result=await req('/api/integration/token',{code,redirect_uri},'integration-test'); assert.equal(result.status,200);
  const token=result.data.token; assert(token.startsWith('aurum_'));
  assert.equal((await req('/api/integration/token',{code,redirect_uri},'integration-test')).status,400);
  const next=await authorize(); const expired=new URL(next.data.url).searchParams.get('code');
  const db=new Database(file);
  db.prepare('UPDATE integration_codes SET expires_at=? WHERE hash=?').run(Date.now()-1,crypto.createHash('sha256').update(expired).digest('hex'));
  assert.equal((await req('/api/integration/token',{code:expired,redirect_uri},'integration-test')).status,400);
  assert.equal((await req('/api/seed/stats',null,token,'GET')).status,200);
  await req('/api/businesses',{slug:'other',name:'Other',admin_pass:'owner2'},'super-test');
  assert.equal((await req('/api/other/stats',null,token,'GET')).status,401);
  assert.equal((await req('/api/seed/settings',{name:'Hacked'},token,'PUT')).status,403);
  await req('/api/seed/reward-tiers',{stamps_required:1,description:'Test reward'},'owner');
  const own=await req('/api/join',{business_slug:'seed',phone:'9930000002',name:'Own'});
  const customers=await req('/api/seed/customers',null,token,'GET');
  const alias=customers.data.find(c=>c.name==='Own').token;
  assert(alias.startsWith('crmcard_')); assert.notEqual(alias,own.data.token);
  assert.equal((await req('/api/stamp',{token:alias},token)).status,200);
  assert.equal((await req('/api/redeem',{token:alias},token)).status,200);
  assert.equal((await req('/api/card?t='+alias,null,null,'DELETE')).status,404);
  assert.equal((await req('/api/card?t='+own.data.token,null,token,'DELETE')).status,403);
  const other=await req('/api/join',{business_slug:'other',phone:'9930000001',name:'Test'});
  assert.equal((await req('/api/stamp',{token:other.data.token},token)).status,401);
  assert.equal(db.prepare('SELECT hash FROM integration_keys').get().hash.includes(token),false);
  assert.equal((await req('/api/integration/revoke',{},token)).status,200);
  assert.equal((await req('/api/seed/stats',null,token,'GET')).status,401);
  db.close(); console.log('Autorización, vencimiento, replay, secreto, origen, permisos, aislamiento y revocación OK');
 } finally {
  child.kill(); await new Promise(resolve=>child.once('exit',resolve)); rmSync(dir,{recursive:true,force:true});
 }
})().catch(e=>{console.error(e);process.exitCode=1;});

