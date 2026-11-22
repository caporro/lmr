#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.LRP_TOKEN, undefined);
assert.equal(process.env.LRP_SECRETS_KEY, undefined);
const args=process.argv.slice(2);
if(args[0]==='auth'){
  if(existsSync(process.env.CLAUDE_CONFIG_DIR+'/signed-out')){
    console.log(JSON.stringify({loggedIn:false}));process.exit(1);
  }
  console.log(JSON.stringify({loggedIn:true,authMethod:existsSync(process.env.CLAUDE_CONFIG_DIR+'/api-key')?'api_key':'claude.ai',subscriptionType:'max'}));
}else{
  assert(args.includes('-p')&&args.includes('--no-session-persistence')&&args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--setting-sources')+1],'');
  assert.equal(args[args.indexOf('--permission-prompts')+1],'none');
  assert.equal(args[args.indexOf('--permission-mode')+1],'bypassPermissions');
  let prompt='';for await(const b of process.stdin)prompt+=b;
  assert(prompt.includes('package/mission.md'));
  assert(readFileSync('CLAUDE.md','utf8').includes('CSV reviewer'));
  if(existsSync('package/hang'))await new Promise(r=>setTimeout(r,10000));
  if(existsSync('package/invalid')){console.log('private invalid provider diagnostic');process.exit(3);}
  const mcp=args.indexOf('--mcp-config');
  if(mcp>=0){
    const cfg=JSON.parse(args[mcp+1]).mcpServers.lrp;
    const client=new Client({name:'claude-fixture',version:'1'});
    await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url),{requestInit:{headers:cfg.headers}}));
    const tools=await client.listTools();assert.equal(tools.tools[0].name,'invia_messaggio');
    const result=await client.callTool({name:'invia_messaggio',arguments:{destinazione:'room',testo:'Claude fixture'}});
    assert(!result.isError);await client.close();
  }
  writeFileSync('output/report.csv',readFileSync('package/assets/data.csv'));
  writeFileSync('result.json',JSON.stringify({rows:1,task_variable:process.env.TASK_TOKEN==='task-fixture-secret'}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'Claude: eseguito 🟢',total_cost_usd:123,
    modelUsage:{'claude-sonnet-fixture':{inputTokens:10,outputTokens:5,cacheReadInputTokens:4,cacheCreationInputTokens:2,costUSD:123}},
    usage:{input_tokens:999,output_tokens:999}}));
}
