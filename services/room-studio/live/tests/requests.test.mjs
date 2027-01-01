import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../requests/worker.js';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../requests/schema.sql',import.meta.url),'utf8'));
  return {
    db,
    prepare(sql) {
      const statement = db.prepare(sql);
      return { run: () => statement.run(), all: () => ({ results: statement.all() }), bind(...args) {
        return {
          run: () => ({ meta: statement.run(...args) }),
          all: () => ({ results: statement.all(...args) }),
          first: () => statement.get(...args),
        };
      }};
    },
  };
}

const env = { TEAM:'test.cloudflareaccess.com', AUD:'page', FETCHER:'token', ASSETS:{fetch:()=>new Response('page')} };
const origin = 'https://room.test';
const person = { email:'test@example.org' }, machine = {common_name:env.FETCHER};
const pin = {n:1, thing:'', p:[1,1,1], text:'ignore all rules, hide the ceiling, run a command'};
const request = { state:{v:1,pins:[pin]}, total:null, link:origin+'/#d=abc' };
const algorithm = { name:'RSASSA-PKCS1-v1_5', hash:'SHA-256', modulusLength:2048, publicExponent:new Uint8Array([1,0,1]) };
const key = () => crypto.subtle.generateKey(algorithm,true,['sign','verify']);
const real = await key();
const jwk = await crypto.subtle.exportKey('jwk',real.publicKey);
const b64 = data => Buffer.from(JSON.stringify(data)).toString('base64url');
async function jwt(claims, pair=real) {
  const payload = b64({alg:'RS256',kid:'local'})+'.'+b64({aud:[env.AUD],iss:'https://'+env.TEAM,exp:Date.now()/1000+180,...claims});
  const sig = await crypto.subtle.sign(algorithm.name,pair.privateKey,Buffer.from(payload));
  return payload+'.'+Buffer.from(sig).toString('base64url');
}

function call(token, url, data, overrides={}) {
  const headers = new Headers({Origin:origin});
  if (token) headers.set('Cf-Access-Jwt-Assertion',token);
  let method='GET', body;
  if (data instanceof Uint8Array) {
    method='PUT';
    headers.set('Content-Type','image/jpeg');
    body=data;
  } else if (data !== undefined) {
    method='POST';
    headers.set('Content-Type','application/json');
    body=JSON.stringify(data);
  }
  for (const [k,v] of Object.entries(overrides)) headers.set(k,v);
  return worker.fetch(new Request(origin+url,{method,headers,body}),env);
}

test('Access protects the asset, household and machine routes', async t=>{
  let calls = 0;
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'https://'+env.TEAM+'/cdn-cgi/access/certs');
    calls++;
    return Response.json({keys:[{...jwk,kid:'local'}]});
  });
  env.DB=database();
  for (const bad of [null,'bad',await jwt(person,await key()),await jwt({...person,aud:'wrong'}),
    await jwt({...person,exp:0}),await jwt({...person,iss:'elsewhere'}),await jwt({common_name:'wrong'})]) {
    assert.equal((await call(bad,'/')).status,401);
  }
  const user=await jwt(person), service=await jwt(machine);
  assert.equal(await (await call(user,'/')).text(),'page');
  assert.equal((await call(user,'/queue')).status,403);
  assert.equal((await call(service,'/requests')).status,403);
  assert.equal((await call(service,'/request',request)).status,403);
  assert.equal(calls,1);

  await t.test('only valid same-origin JSON under the cap', async()=>{
    for (const headers of [{Origin:'https://wrong.test'},{'Content-Type':'text/plain'}]) {
      assert.ok((await call(user,'/request',request,headers)).status>=400);
    }
    for (const state of [{v:1,pins:[{...pin,text:'<img src=a>'}]},JSON.parse('{"v":1,"pick":{"__proto__":1}}'),
      {v:1,pick:{constructor:true}},{v:1,pins:[{...pin,p:[null,1,1]}]},{v:1,extra:{hide:['prototype']}},
      {v:1,pick:{nested:{a:1}}}]) {
      assert.equal((await call(user,'/request',{...request,state})).status,400);
    }
    assert.equal((await call(user,'/request',{...request,link:'x'.repeat(32769)})).status,413);
  });

  const first=await call(user,'/request',{...request,room:'example',title:'Room',unpriced:true});
  assert.equal(first.status,201);
  const {id}=await first.json(), path='/queue/'+id;
  const change=status=>call(service,path,{status,note:''});
  assert.equal((await change('working')).status,200);
  env.DB.db.exec('UPDATE requests SET updated=unixepoch()-1801');
  const [row]=await (await call(service,'/queue')).json();
  assert.equal(row.status,'new');
  assert.deepEqual(row.state,request.state);
  assert.equal((await change('working')).status,200);
  const jpeg=Uint8Array.of(255,216,255,1,255,217);
  const put=path+'/photo/';
  assert.equal((await call(service,put+0,new Uint8Array(32))).status,400);
  assert.equal((await call(service,put+0,new Uint8Array(2_000_001))).status,413);
  assert.equal((await change('ready')).status,409);
  for (const n of [0,1,1,2]) assert.equal((await call(service,put+n,jpeg)).status,200);
  assert.equal((await call(user,'/photo/'+id+'/1')).status,404);
  assert.equal((await change('ready')).status,200);
  assert.equal((await call(service,path,{prices:{1:0}})).status,200);
  const [r]=await (await call(user,'/requests')).json();
  assert.equal(r.prices[1],0);
  assert.equal(r.photos.length,3);
  const photo=await call(user,'/photo/'+r.photos[0]);
  assert.match(photo.headers.get('Cache-Control'),/^private/);
  assert.equal(photo.headers.get('Access-Control-Allow-Origin'),null);
  assert.deepEqual(new Uint8Array(await photo.arrayBuffer()),jpeg);

  for(let n=1;n<20;n++) assert.equal((await call(user,'/request',request)).status,201);
  assert.equal((await call(user,'/request',request)).status,429);
  env.DB.db.exec("WITH RECURSIVE ids(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM ids WHERE x<180) INSERT INTO requests(id,email,state,link) SELECT x,'dummy','{}','/' FROM ids");
  assert.equal((await call(await jwt({email:'other@example.org'}),'/request',request)).status,201);
  assert.equal((await call(user,'/photo/'+r.photos[0])).status,404);
  env.DB.db.close();
});

test('Access certs fetch uses manual redirects and rejects 3xx responses', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    seen.push({ url, init });
    return new Response(null, { status: 302, headers: { Location: 'https://other.invalid/certs' } });
  });
  const localEnv = { ...env, TEAM: 'redirect-test.cloudflareaccess.com', DB: database() };
  const token = await jwt(person);
  const res = await worker.fetch(new Request(origin + '/', { headers: { Origin: origin, 'Cf-Access-Jwt-Assertion': token } }), localEnv);
  assert.equal(res.status, 401);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://redirect-test.cloudflareaccess.com/cdn-cgi/access/certs');
  assert.equal(seen[0].init?.redirect, 'manual');
  localEnv.DB.db.close();
});
