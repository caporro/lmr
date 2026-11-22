import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { gateway } from '../dist/gateway/server.js';
import { GatewayStore, hash } from '../dist/gateway/store.js';
import { missionPackage } from '../dist/gateway/package.js';
import { server } from '../dist/server.js';

const ORIGIN='https://gateway.example';
const KEY='12'.repeat(32), LOGIN='owner-login-fixture-'.repeat(3), ADMIN='admin-bearer-fixture-'.repeat(3);
const API='runner-token-fixture-'.repeat(3);
function dir(t){const p=mkdtempSync(join(tmpdir(),'lrp-gateway-test-'));t.after(()=>rmSync(p,{recursive:true,force:true}));return p;}
function options(path,runners=[]){return{dataDir:path,storageKey:KEY,publicOrigin:ORIGIN,loginSecret:LOGIN,adminToken:ADMIN,runners};}
async function oauth(app,granted='lrp:read lrp:write'){
  const redirect='https://client.example/callback';
  const registered=await app.inject({method:'POST',url:'/oauth/register',payload:{redirect_uris:[redirect],token_endpoint_auth_method:'none'}});
  assert.equal(registered.statusCode,201,registered.body);const client=registered.json().client_id;
  const verifier=randomBytes(32).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
  const q=new URLSearchParams({response_type:'code',client_id:client,redirect_uri:redirect,code_challenge:challenge,code_challenge_method:'S256',scope:granted,state:'state-fixture',resource:ORIGIN+'/mcp'});
  const page=await app.inject('/oauth/authorize?'+q);assert.equal(page.statusCode,200,page.body);
  const ticket=/name="ticket" value="([^"]+)"/.exec(page.body)[1];
  const allowed=await app.inject({method:'POST',url:'/oauth/authorize',headers:{origin:ORIGIN},payload:{ticket,password:LOGIN}});
  assert.equal(allowed.statusCode,302,allowed.body);
  const target=new URL(allowed.headers.location);assert.equal(target.searchParams.get('state'),'state-fixture');
  const grant={grant_type:'authorization_code',client_id:client,redirect_uri:redirect,code:target.searchParams.get('code'),code_verifier:verifier,resource:ORIGIN+'/mcp'};
  const response=await app.inject({method:'POST',url:'/oauth/token',payload:grant});assert.equal(response.statusCode,200,response.body);
  return{...response.json(),client,grant,ticket};
}
const manifest={format_version:'1.0',mission_id:'gateway-task',version:1,title:'Gateway task',enabled:true,workspace:'temporary',schedule:{immediate:true},parameters:{},mission:'mission.md',agent:'agent.md',skills:[],assets:[]};
const files=[{path:'mission.md',content:'Make a report.'},{path:'agent.md',content:'Work autonomously.'}];
async function backend(t,p){
  const harness={describe(){return{harness:{type:'fixture',version:'1'},runUsage:false,accountLimits:false};},async health(){return'ready';},async inspect(){return{...this.describe(),parameters:{}};},async validate(){},
    async run(_b,cwd){await writeFile(join(cwd,'output','receipt.txt'),'gateway result\n');await writeFile(join(cwd,'output','proof.bin'),Buffer.from([0,255,1,254]));return{status:'succeeded',text:'done'};}};
  const app=server({token:API,runnerId:'backend-fixture',name:'Fixture',dataDir:join(p,'backend'),max:1,harness,environment:{key:'34'.repeat(32)}});
  const url=await app.listen({host:'127.0.0.1',port:0});t.after(()=>app.close());
  return{app,config:{id:'fixture',expectedId:'backend-fixture',url,token:API}};
}
async function finished(b,run){for(let i=0;i<200;i++){const r=await b.request('GET','/v1/runs/'+run);if(r.status!=='running')return r;await delay(10);}throw Error('backend timeout');}

test('gateway advertises OAuth discovery and authenticates MCP before parsing request bodies',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const r=await g.app.inject({method:'POST',url:'/mcp',headers:{'content-type':'application/json'},payload:'invalid JSON'});
 assert.equal(r.statusCode,401);assert(r.headers['www-authenticate'].includes('/.well-known/oauth-protected-resource/mcp'));
 const discovery=(await g.app.inject('/.well-known/oauth-authorization-server')).json();assert.deepEqual(discovery.code_challenge_methods_supported,['S256']);
 assert.equal((await g.app.inject('/health')).statusCode,200);
 assert.equal((await g.app.inject({method:'POST',url:'/oauth/register',payload:{redirect_uris:['javascript:alert(1)']}})).statusCode,400);
});

test('OAuth PKCE codes are bound to redirect and client, single-use, and refresh replay revokes its token family',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const token=await oauth(g.app);
 assert.equal((await g.app.inject({method:'POST',url:'/oauth/token',payload:token.grant})).statusCode,400);
 assert(!readFileSync(join(p,'gateway','gateway.sqlite')).includes(Buffer.from(token.access_token)));
 assert(g.store.db.prepare('SELECT id FROM access_tokens WHERE id=?').get(hash(token.access_token)));
 const fresh=await g.app.inject({method:'POST',url:'/oauth/token',payload:{grant_type:'refresh_token',client_id:token.client,refresh_token:token.refresh_token}});
 assert.equal(fresh.statusCode,200,fresh.body);const next=fresh.json();
 assert.equal((await g.app.inject({method:'POST',url:'/oauth/token',payload:{grant_type:'refresh_token',client_id:token.client,refresh_token:token.refresh_token}})).statusCode,400);
 assert(!g.store.db.prepare('SELECT id FROM access_tokens WHERE id=?').get(hash(next.access_token)));
});

test('OAuth login requires same-origin POST, a valid one-use ticket and the gateway owner secret',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const token=await oauth(g.app);
 assert.equal((await g.app.inject({method:'POST',url:'/oauth/authorize',headers:{origin:'https://attacker.example'},payload:{ticket:token.ticket,password:LOGIN}})).statusCode,403);
 assert.equal((await g.app.inject({method:'POST',url:'/oauth/authorize',headers:{origin:ORIGIN},payload:{ticket:token.ticket,password:LOGIN}})).statusCode,401);
 const bad=await g.app.inject('/oauth/authorize?'+new URLSearchParams({response_type:'code',client_id:token.client,redirect_uri:'https://attacker.example/',code_challenge:'a'.repeat(43),code_challenge_method:'S256'}));assert.equal(bad.statusCode,400);
});

test('deterministic generated ZIPs validate against the real LRP parser and reject traversal',async()=>{
 const a=await missionPackage(manifest,files),b=await missionPackage(Object.fromEntries(Object.entries(manifest).reverse()),[...files].reverse());
 assert.deepEqual(a.bytes,b.bytes);assert.equal(a.manifest.mission_id,'gateway-task');
 await assert.rejects(missionPackage(manifest,[...files,{path:'../escape',content:'x'}]));
 await assert.rejects(missionPackage(manifest,[...files,{path:'manifest.json',content:'x'}]));
 await assert.rejects(missionPackage(manifest,[...files,{path:'a.bin',content:'bad base64',encoding:'base64'}]));
});

test('gateway retains encrypted exact ZIPs, deduplicates publication and refuses conflicting versions',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const m={...manifest,env:{SYNTHETIC:'private-package-fixture'}};
 const receipt=await g.broker.publish('fixture',m,files,false);await finished(g.broker.runner('fixture'),receipt.run_id);
 assert.deepEqual(await g.broker.publish('fixture',m,files,false),receipt);
 await assert.rejects(g.broker.publish('fixture',{...m,title:'changed'},files,false),e=>e.code==='version_conflict');
 const row=g.store.db.prepare('SELECT package FROM publications').get();assert(!Buffer.from(row.package).includes(Buffer.from('private-package-fixture')));
 const history=await g.broker.runner('fixture').request('GET','/v1/runs');assert.equal(history.items.length,1);
});

test('gateway verifies and durably archives all bytes before ACK and serves signed binary downloads',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const r=g.broker.runner('fixture'),receipt=await g.broker.publish('fixture',manifest,files,false);await finished(r,receipt.run_id);
 const original=r.request.bind(r);let acks=0;
 r.request=async(method,path,...args)=>{if(path==='/v1/outbox/ack'){
   acks++;assert(g.store.db.prepare('SELECT run FROM deliveries WHERE run=?').get(receipt.run_id));
   assert.equal(g.store.db.prepare('SELECT count(*) AS n FROM files WHERE run=?').get(receipt.run_id).n,2);
 }return original(method,path,...args);};
 const [result,other]=await Promise.all([g.broker.collect('fixture',receipt.run_id),g.broker.collect('fixture',receipt.run_id)]);
 assert.equal(result.run_id,other.run_id);assert.equal(acks,1);
 assert.deepEqual((await original('GET','/v1/outbox')).items,[]);
 const bin=result.attachments.find(a=>a.name==='proof.bin'),url=new URL(bin.download_url);
 const response=await g.app.inject(url.pathname+url.search);assert.equal(response.statusCode,200);assert.deepEqual(response.rawPayload,Buffer.from([0,255,1,254]));
 assert(response.headers['content-disposition'].startsWith('attachment;'));
 assert.equal((await g.app.inject(url.pathname+url.search.replace('signature=','signature=wrong'))).statusCode,401);
 assert.equal((await g.app.inject(url.pathname+'?expires=1&signature=invalid')).statusCode,401);
});

test('lost ACK response recovers after gateway restart without downloading freed runner files',async t=>{
 const p=dir(t),b=await backend(t,p),opts=options(join(p,'gateway'),[b.config]);let g=gateway(opts);t.after(()=>g.app.close());
 const r=g.broker.runner('fixture'),receipt=await g.broker.publish('fixture',manifest,files,false);await finished(r,receipt.run_id);
 const original=r.request.bind(r);
 r.request=async(method,path,...args)=>{const result=await original(method,path,...args);if(path==='/v1/outbox/ack')throw Error('lost response');return result;};
 await assert.rejects(g.broker.collect('fixture',receipt.run_id));assert.deepEqual((await original('GET','/v1/outbox')).items,[]);
 await g.app.close();g=gateway(opts);
 const next=g.broker.runner('fixture'),call=next.request.bind(next);
 next.request=async(method,path,...args)=>{assert(!path.includes('/attachments/'));return call(method,path,...args);};
 const result=await g.broker.collect('fixture',receipt.run_id);assert.equal(result.attachments.length,2);
 await b.app.close();assert.equal((await g.broker.resultFor('fixture',receipt.run_id)).run_id,receipt.run_id);
});

test('corrupt backend attachment never creates a delivery or sends ACK',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const r=g.broker.runner('fixture'),receipt=await g.broker.publish('fixture',manifest,files,false);await finished(r,receipt.run_id);
 const original=r.request.bind(r);let ack=false;
 r.request=async(method,path,...args)=>{if(path==='/v1/outbox/ack')ack=true;if(path.includes('/attachments/'))return Buffer.from('corrupt');return original(method,path,...args);};
 await assert.rejects(g.broker.collect('fixture',receipt.run_id));assert.equal(ack,false);assert.equal(g.store.db.prepare('SELECT count(*) AS n FROM deliveries').get().n,0);
});

test('uncertain manual starts reconcile with GET and never replay an unreceived command',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 await g.broker.publish('fixture',{...manifest,schedule:null},files,false);const r=g.broker.runner('fixture'),original=r.request.bind(r);let posts=0;
 r.request=async(method,path,...args)=>{if(path.endsWith('/run')&&method==='POST'){posts++;throw Error('network unavailable');}return original(method,path,...args);};
 await assert.rejects(g.broker.start('fixture','gateway-task','intent-1'));
 await assert.rejects(g.broker.start('fixture','gateway-task','intent-1'),e=>e.code==='not_found');assert.equal(posts,1);
 const started=await g.broker.start('fixture','gateway-task','intent-2').catch(()=>undefined);assert.equal(started,undefined);assert.equal(posts,2);
});

test('real MCP transport enforces read/write scopes and exposes domain-specific tools only',async t=>{
 const p=dir(t),b=await backend(t,p),g=gateway(options(join(p,'gateway'),[b.config]));t.after(()=>g.app.close());
 const token=await oauth(g.app,'lrp:read'),address=await g.app.listen({host:'127.0.0.1',port:0});
 const client=new Client({name:'gateway-test',version:'1'});t.after(()=>client.close());
 await client.connect(new StreamableHTTPClientTransport(new URL(address+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token.access_token}}}));
 const tools=(await client.listTools()).tools;assert(tools.some(t=>t.name==='get_run'));assert(!tools.some(t=>t.name==='run_mission'));
 assert(!tools.some(t=>/^(get|post|fetch)$/.test(t.name)));
 const blocked=await client.callTool({name:'run_mission',arguments:{runner:'fixture',mission_id:'x',request_id:'intent'}});assert(blocked.isError);
 const list=await client.callTool({name:'list_runners',arguments:{}});assert(!list.isError);assert.equal(list.structuredContent.result[0].harness.type,'fixture');
});

test('gateway storage detects a wrong encryption key without leaking its ownership lock',t=>{
 const p=dir(t);const s=new GatewayStore(p,KEY);s.close();assert.throws(()=>new GatewayStore(p,'ff'.repeat(32)));
 const again=new GatewayStore(p,KEY);again.close();
});
