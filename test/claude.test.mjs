import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync}from'node:fs';
import{tmpdir}from'node:os';
import{join}from'node:path';
import{fileURLToPath}from'node:url';
import{setTimeout as delay}from'node:timers/promises';
import{ClaudeCode,claudeUsage}from'../dist/adapters/claude-code.js';
import{envName}from'../dist/contract.js';
import{server}from'../dist/server.js';
import{archive}from'./helpers.mjs';
const fixture=fileURLToPath(new URL('./fixture-claude.mjs',import.meta.url));
function home(t){const p=mkdtempSync(join(tmpdir(),'claude-fixture-'));const old=process.env.CLAUDE_CONFIG_DIR;process.env.CLAUDE_CONFIG_DIR=p;
 t.after(()=>{if(old===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=old;rmSync(p,{recursive:true,force:true});});return p;}
async function done(app,id){for(let i=0;i<240;i++){const r=(await app.inject({url:'/v1/runs/'+id,headers:{authorization:'Bearer test-token'}})).json();if(r.status!=='running')return r;await delay(25);}throw Error('timeout');}
test('Claude subscription auth, configured aliases and reserved process controls',async t=>{
 const p=home(t),h=new ClaudeCode(fixture,'container');assert.equal(await h.health(),'ready');
 assert.deepEqual((await h.inspect()).parameters.model.options,['sonnet','opus','haiku']);
 await assert.rejects(h.validate({model:'missing'}),e=>e.code==='unknown_model');
 await assert.rejects(h.validate({model:'sonnet',permission_mode:'bypassPermissions'}));
 writeFileSync(join(p,'signed-out'),'');assert.equal(await h.health(),'login_required');rmSync(join(p,'signed-out'));
 writeFileSync(join(p,'api-key'),'');assert.equal(await h.health(),'login_required');
 assert.equal(await new ClaudeCode('/missing/claude','container').health(),'unavailable');
 for(const name of ['CLAUDE_CONFIG_DIR','ANTHROPIC_API_KEY','MCP_ADMIN_TOKEN'])assert.equal(envName.safeParse(name).success,false);
});
test('Claude executes through LRP, captures model usage once and omits subscription dollar estimates',async t=>{
 const p=home(t);const app=server({token:'test-token',runnerId:'claude-test',name:'fixture',dataDir:join(p,'db'),max:1,
 harness:new ClaudeCode(fixture,'container'),environment:{key:'ef'.repeat(32)}});t.after(()=>app.close());
 const z=archive(1,{schedule:{immediate:true},parameters:{model:'sonnet',reasoning_effort:'low',timeout_seconds:5},env:{TASK_TOKEN:'task-fixture-secret'}});
 const response=await app.inject({method:'POST',url:'/v1/missions',headers:{authorization:'Bearer test-token','content-type':'application/zip'},payload:z});
 assert.equal(response.statusCode,201,response.body);const r=await done(app,response.json().run_id);
 assert.equal(r.status,'succeeded',JSON.stringify(r));assert.equal(r.text,'Claude: eseguito 🟢');assert.deepEqual(r.data,{rows:1,task_variable:true});
 assert.equal(r.usage.items.length,1);assert.equal(r.usage.items[0].input_tokens,10);assert.equal(r.usage.items[0].output_tokens,5);
 assert.equal(r.usage.items[0].cost,undefined);assert.equal(r.attachments[0].name,'report.csv');
});
test('Claude kills hung subprocesses and sanitizes malformed provider output',async t=>{
 const p=home(t),app=server({token:'test-token',runnerId:'claude-errors',name:'fixture',dataDir:join(p,'db'),max:1,harness:new ClaudeCode(fixture,'container')});t.after(()=>app.close());
 for(const file of ['hang','invalid']){const response=await app.inject({method:'POST',url:'/v1/missions',headers:{authorization:'Bearer test-token','content-type':'application/zip'},
 payload:archive(1,{mission_id:file,schedule:{immediate:true},parameters:{model:'sonnet',timeout_seconds:file==='hang'?1:5}},{[file]:''})});assert.equal(response.statusCode,201,response.body);
 const r=await done(app,response.json().run_id);assert.equal(r.status,'failed');assert.match(r.error,file==='hang'?/timed out/:/Invalid Claude/);assert(!JSON.stringify(r).includes('private invalid'));}
});
test('Claude uses only its run-scoped MCP destinations',async t=>{
 const p=home(t),sent=[];const app=server({token:'test-token',runnerId:'claude-mcp',name:'fixture',dataDir:join(p,'db'),max:1,harness:new ClaudeCode(fixture,'container'),
 environment:{key:'ab'.repeat(32),container:{BOT:'synthetic-bot'}},telegramSender:async(...a)=>{sent.push(a);}});t.after(()=>app.close());
 const response=await app.inject({method:'POST',url:'/v1/missions',headers:{authorization:'Bearer test-token','content-type':'application/zip'},payload:archive(1,{schedule:{immediate:true},parameters:{model:'sonnet',timeout_seconds:5},channels:{bot:{type:'telegram',token:'$BOT',destinations:{room:{chat_id:'42'}}}}})});
 assert.equal(response.statusCode,201,response.body);assert.equal((await done(app,response.json().run_id)).status,'succeeded');assert.equal(sent.length,1);
});
test('Claude usage fallback omits unknown counters and costs',()=>{
 assert.equal(claudeUsage({},'sonnet',true),undefined);const r=claudeUsage({usage:{input_tokens:7,output_tokens:2},total_cost_usd:9},'sonnet',false);
 assert.equal(r.coverage,'partial');assert.deepEqual(r.items,[{provider:'anthropic',model:'sonnet',input_tokens:7,output_tokens:2}]);
});
