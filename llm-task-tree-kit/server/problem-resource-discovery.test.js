import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {problemResourceQuery,resourceObservation,createProblemResourceRefresh,searchProblemResources} from './problem-resource-discovery.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const observe=(intent='定位进程退出后为什么仍然等待',tool='exec_command')=>({text:intent,toolCalls:[{function:{name:tool,arguments:JSON.stringify({command:'PRIVATE_COMMAND_BODY'})}}]});

test('query preserves current mechanisms and user correction without raw source, commands or credentials',()=>{
 const result=observe('验证输出管道的退出事件\n```js\nPRIVATE_CODE\n```\npassword=PRIVATE_SECRET');
 const recent=[resourceObservation(result,[{ok:false,message:{content:JSON.stringify({ok:false,error:'stdout 管道尚未关闭',stdout:'PRIVATE_PAGE'.repeat(10000)})}}])];
 const query=problemResourceQuery({objective:'修复工具挂起，让命令完成后能返回',recent,latestUser:'先处理管道，不要重跑已完成命令'});
 assert.match(query,/stdout 管道尚未关闭/);assert.match(query,/输出管道的退出事件/);assert.match(query,/不要重跑/);
 assert.doesNotMatch(query,/PRIVATE_|password/);assert.ok(query.length<2000);
});

test('query prioritizes the latest concrete obstacle and captures nonzero exits inside a batched receipt',()=>{
 const old=resourceObservation(observe('原先的资料调查'));
 const current=resourceObservation(observe('修复真实接口'),[{message:{content:JSON.stringify({results:[{exitCode:2,stderr:'参数形状不一致',stdout:'PRIVATE_FULL_LOG'}]})}}]);
 const query=problemResourceQuery({objective:'宽泛目标'.repeat(100),recent:[old,current]});
 assert.ok(query.indexOf('参数形状不一致')<query.indexOf('当前任务'));assert.ok(query.indexOf('当前任务')<query.indexOf('原先的资料调查'));
 assert.doesNotMatch(query,/PRIVATE_FULL_LOG/);
});

test('batched research contributes its questions but never copies command or file bodies',()=>{
 const item=resourceObservation({toolCalls:[{function:{name:'web_search_batch',arguments:JSON.stringify({queries:[{query:'输出管道关闭事件'},'进程退出与子进程继承句柄'],content:'PRIVATE_BODY'})}}]});
 const query=problemResourceQuery({objective:'解决挂起',recent:[item]});
 assert.match(query,/输出管道关闭事件/);assert.match(query,/子进程继承句柄/);assert.doesNotMatch(query,/PRIVATE_BODY/);
});

test('three-response cadence coalesces slow searches and never lets older results overwrite a newer lookup',async()=>{
 const seen=[],events=[],deferred=Promise.withResolvers();
 const refresh=createProblemResourceRefresh({objective:'恢复挂起命令',notify:e=>events.push(e),search:async query=>{
  seen.push(query);if(seen.length===1)return deferred.promise;
  return {recommendations:'NEW_METHOD',discovery:{status:'completed',resultCount:1}};
 }});
 for(let i=0;i<2;i++){refresh.observe(observe());refresh.checkpoint();}await tick();assert.equal(seen.length,0);
 refresh.observe(observe());refresh.checkpoint();await tick();assert.equal(seen.length,1);
 for(let i=0;i<6;i++){refresh.observe(observe('当前问题'+i));refresh.checkpoint('修复新的问题');}
 await tick();assert.equal(seen.length,1,'only one in flight');
 deferred.resolve({recommendations:'OLD_METHOD',discovery:{status:'completed',resultCount:1}});await tick();await tick();
 assert.equal(seen.length,2);assert.match(seen[1],/当前问题5/);assert.match(refresh.message().content,/NEW_METHOD/);
 assert.doesNotMatch(refresh.message().content,/OLD_METHOD/);assert.deepEqual(events.filter(e=>e.method==='resources/search-started').map(e=>e.params.round),[3,9]);
 refresh.close();assert.equal(refresh.message(),null);
});

test('empty or failed discovery clears stale advice; stopping suppresses late results',async()=>{
 let mode=0;const deferred=Promise.withResolvers();
 const refresh=createProblemResourceRefresh({objective:'排错',search:async()=>mode===0?{recommendations:'FIRST',discovery:{status:'completed'}}:mode===1?{recommendations:'',discovery:{status:'empty'}}:deferred.promise});
 const checkpoint=async()=>{for(let i=0;i<3;i++)refresh.observe(observe());refresh.checkpoint();await tick();};
 await checkpoint();assert.match(refresh.message().content,/FIRST/);
 mode=1;await checkpoint();assert.equal(refresh.message(),null);
 mode=2;await checkpoint();refresh.close();deferred.resolve({recommendations:'LATE',discovery:{status:'completed'}});await tick();assert.equal(refresh.message(),null);
});

test('installed router receives a self-contained concrete query without replaying dispatcher or maintenance',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'problem-resources-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'hooks'));
 await writeFile(path.join(root,'hooks/skill-router.mjs'),`let raw='';for await(const c of process.stdin)raw+=c;const i=JSON.parse(raw);if(i.hook_event_name!=='UserPromptSubmit'||!i.prompt.startsWith('这个问题：'))process.exit(2);console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'- concrete-debugger [Skill]\\n  Read: /registered/SKILL.md'}}));`);
 await writeFile(path.join(root,'hooks/hook-dispatch.mjs'),`throw Error('must not replay all hooks');`);
 const result=await searchProblemResources({codexHome:root,cwd:root,environment:process.env,query:'退出事件未到达'});
 assert.equal(result.discovery.status,'completed');assert.equal(result.discovery.resultCount,1);assert.match(result.recommendations,/concrete-debugger/);
 assert.equal(result.discovery.exitCode,0);
});

test('missing and broken router are visible discovery failures instead of business failures',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'bad-resource-router-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const args={codexHome:root,cwd:root,environment:process.env,query:'挂起'};
 assert.equal((await searchProblemResources(args)).discovery.errorCode,'RESOURCE_ROUTER_MISSING');
 await mkdir(path.join(root,'hooks'));await writeFile(path.join(root,'hooks/skill-router.mjs'),`console.error('broken index');process.exit(1);`);
 const result=await searchProblemResources(args);assert.equal(result.discovery.status,'unavailable');assert.equal(result.discovery.exitCode,1);assert.match(result.discovery.stderr,/broken index/);
});

test('successful router warnings remain diagnostics instead of hiding usable recommendations',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'warning-resource-router-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'hooks'));
 const file=path.join(root,'hooks/skill-router.mjs');
 const args={codexHome:root,cwd:root,environment:process.env,query:'修复命令等待'};
 for(const recommendations of ['- concrete-debugger [Skill]\n  Read: /registered/SKILL.md','']){
  await writeFile(file,`console.error('ExperimentalWarning: optional proxy agent');console.log(JSON.stringify({hookSpecificOutput:{additionalContext:${JSON.stringify(recommendations)}}}));`);
  const result=await searchProblemResources(args);
  assert.equal(result.discovery.status,recommendations?'completed':'empty');
  assert.equal(result.discovery.errorCode,'');assert.equal(result.discovery.warningCode,'RESOURCE_ROUTER_WARNING');
  assert.match(result.discovery.stderr,/optional proxy agent/);assert.equal(result.recommendations,recommendations);
 }
 await writeFile(file,`console.error('warning');console.log('not JSON');`);
 assert.equal((await searchProblemResources(args)).discovery.errorCode,'RESOURCE_ROUTER_INVALID_JSON');
});

test('periodic resource notification preserves successful lookup warning classification',async()=>{
 const events=[];
 const refresh=createProblemResourceRefresh({objective:'修复等待',notify:event=>events.push(event),search:async()=>({
  recommendations:'- debugger [Skill]',discovery:{status:'completed',resultCount:1,errorCode:'',warningCode:'RESOURCE_ROUTER_WARNING'}
 })});
 for(let i=0;i<3;i++)refresh.observe(observe());refresh.checkpoint();await tick();
 const event=events.find(event=>event.method==='resources/search-completed');
 assert.equal(event.params.status,'completed');assert.equal(event.params.warningCode,'RESOURCE_ROUTER_WARNING');
 refresh.close();
});


test('credential keywords preserve the task, while assigned values are masked locally',()=>{
 for(const objective of ['修复现有项目，使用密码登录验收','Repair password login and authorization handling']){
  const query=problemResourceQuery({objective});
  assert.ok(query.includes(objective),'credential terminology is task semantics, not a credential');
 }
 const query=problemResourceQuery({objective:'修复登录，password="SYNTHETIC_PASSWORD"，继续验证登出\n检查API，api_key: SYNTHETIC_KEY; 保留授权错误定位',latestUser:'Authorization: Bearer SYNTHETIC_TOKEN\n继续验证访问控制'});
 assert.match(query,/修复登录.*继续验证登出/);assert.match(query,/保留授权错误定位/);assert.match(query,/继续验证访问控制/);
 assert.doesNotMatch(query,/SYNTHETIC_/);
});

test('fenced and inline credentials never escape into an optional query',()=>{
 const query=problemResourceQuery({objective:'修复密码登录\n```json\n{"password":"SYNTHETIC_FENCED"}\n```\n继续验证会话退出',latestUser:'`api_key=SYNTHETIC_INLINE` 请保持接口兼容'});
 assert.match(query,/修复密码登录/);assert.match(query,/验证会话退出/);assert.match(query,/保持接口兼容/);
 assert.doesNotMatch(query,/SYNTHETIC_|```/);
});

test('redaction covers adjacent credential formats and both fenced block styles',()=>{
 const query=problemResourceQuery({objective:'验证登录和会话退出；密码为 SYNTHETIC_CHINESE，继续验收；password is SYNTHETIC_ENGLISH; token=SYNTHETIC_TOKEN; api key="SYNTHETIC_SPACED"\n~~~text\nSYNTHETIC_OPAQUE_FENCE\n~~~\n仍需检查会话过期'});
 assert.match(query,/验证登录和会话退出/);assert.match(query,/继续验收/);assert.match(query,/检查会话过期/);
 assert.doesNotMatch(query,/SYNTHETIC_/);
});

test('opaque authorization schemes and whitespace CLI credential values are fully masked',()=>{
 for(const privateInput of [
  'Authorization: Negotiate SYNTHETIC_TICKET',
  'Authorization: Digest username="demo", response="SYNTHETIC_DIGEST_SECRET"',
  'login --password SYNTHETIC_CLI_SECRET --check',
  'login --api-key "SYNTHETIC_CLI_KEY" --check'
 ]){
  const query=problemResourceQuery({objective:'验证登录和退出\n'+privateInput+'\n保留原接口'});
  assert.match(query,/验证登录和退出/);assert.match(query,/保留原接口/);assert.doesNotMatch(query,/SYNTHETIC_/);
 }
});
