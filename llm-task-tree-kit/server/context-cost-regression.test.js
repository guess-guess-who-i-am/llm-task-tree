import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {saveAttachment,loadAttachment,materializeAttachments} from './chat-attachments.js';
import {nodeMaterialContext,updateNodeMaterial} from './node-materials.js';
import {createAgentRuntime} from './agent-runtime.js';
import {createAgentDirectory} from './agent-directory.js';
import {createDeepSeekContext} from './deepseek-context.js';
import {readRequestText} from './test-request-body.js';
const bytes=x=>Buffer.byteLength(JSON.stringify(x));
async function fixture(t){const projectRoot=await mkdtemp(path.join(os.tmpdir(),'context-cost-'));t.after(()=>rm(projectRoot,{recursive:true,force:true}));return {projectRoot,treeId:'method',nodeId:'N1'};}
async function runtime(t,scope){const r=await createAgentRuntime({cwd:scope.projectRoot,homeDir:scope.projectRoot,codexHome:path.join(scope.projectRoot,'codex'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});t.after(()=>r.close());return r;}
test('large attachments use recoverable full sources instead of megabyte payloads, including the last requirement',async t=>{
 const scope=await fixture(t),full='正文资料\n'.repeat(60000)+'最后验收：必须保留患者退出能力';
 const ref=await saveAttachment({...scope,name:'需求.md',bytes:Buffer.from(full)});
 const input=[{role:'user',content:'按末尾验收要求实现，撤销之前的红色方案，改成蓝色。',attachments:[ref]}],snapshot=structuredClone(input);
 const model=await materializeAttachments(input,scope);assert.ok(bytes(model)<20000,'attachment body must not be permanently replayed');
 assert.match(JSON.stringify(model),/改成蓝色/);assert.deepEqual(input,snapshot);
 const loaded=await loadAttachment({...scope,id:ref.id}),extracted=path.join(path.dirname(loaded.file),'extracted.txt');
 assert.equal(await readFile(extracted,'utf8'),full);assert.match(JSON.stringify(model),/extracted.txt/);
 const r=await runtime(t,scope),tail=await r.call('read_file',{path:extracted,offset:60001,limit:1});
 assert.equal(tail.content,'最后验收：必须保留患者退出能力');assert.equal(tail.complete,true);
 await updateNodeMaterial(scope,{action:'add',id:ref.id});const branch=await nodeMaterialContext({...scope,nodeIds:['N1']});
 assert.ok(bytes(branch)<20000);assert.doesNotMatch(JSON.stringify(branch),/正文资料/);assert.match(JSON.stringify(branch),/extracted.txt/);
});
test('read_file pagination traverses huge single-line Unicode text without losing characters or returning everything',async t=>{
 const scope=await fixture(t),r=await runtime(t,scope),file=path.join(scope.projectRoot,'long.txt'),full='你好😀é'.repeat(14000)+'\n尾部验收\n';await writeFile(file,full);
 let args={path:file},recovered='',calls=0;
 do {const value=await r.call('read_file',args);assert.ok(Buffer.byteLength(value.content)<=32768);recovered+=value.content;calls++;args=value.nextRead;if(value.complete)assert.equal(args,undefined);assert.ok(calls<30);}while(args);
 assert.equal(recovered,full);assert.ok(calls>1);
 await assert.rejects(r.call('read_file',{path:file,offset:-1,limit:1}));
});
test('agent status polling does not reload or repeat historical reports; explicit history still works',async t=>{
 const scope=await fixture(t),id=randomUUID(),report='完整交付报告'.repeat(30000);let loads=0;
 const run={id,jobs:[{taskId:'a',nodeId:'N1',title:'实现功能',status:'completed',output:report}]};
 const directory=createAgentDirectory({projectRoot:scope.projectRoot,loadRun:async()=>{loads++;return run;}});directory.record(run);
 const agentId=(await directory.list())[0].agentId,value=await directory.tool('agent_read',{agentId});
 assert.ok(bytes(value)<5000);assert.equal(loads,0);assert.equal(value.status,'completed');
 const history=await directory.tool('agent_read',{agentId,detail:'history'});assert.equal(history.turns[0].report,report);assert.equal(loads,1);
});
test('irreducible fixed input does not charge summaries repeatedly for a tiny narration prefix',async()=>{
 let calls=0;const fixed={role:'system',content:'固定资料'.repeat(110000)},request={role:'user',content:'继续当前任务'};
 const context=createDeepSeekContext({windowTokens:270000,compactionThresholdTokens:200000,protectedMessages:[request],summarize:async()=>{calls++;return '已核对部分内容';}});
 let messages=[fixed,...Array.from({length:12},(_,i)=>({role:i%2?'assistant':'user',content:'少量历史说明'.repeat(100)})),request];
 for(let i=0;i<3;i++){messages=await context.prepare(messages);messages.push({role:'assistant',content:'已读取一份资料继续执行。'.repeat(200)});}
 assert.equal(calls,0,'fixed over-capacity inputs cannot be reduced by summarizing a few KB of narration');
});
test('document windows persist complete extraction, read the tail and follow changed source bytes',async t=>{
 const scope=await fixture(t),r=await runtime(t,scope),file=path.join(scope.projectRoot,'requirements.md'),full='重要细节😀'.repeat(18000)+'\n最后验收目标：可撤销\n';await writeFile(file,full);
 const first=await r.call('read_document',{path:file});assert.ok(Buffer.byteLength(first.content)<=32768);assert.equal(first.complete,false);assert.equal(await readFile(first.textPath,'utf8'),full);
 let recovered=first.content,next=first.nextRead;
 while(next){const v=await r.call('read_document',next);assert.equal(v.textPath,first.textPath);recovered+=v.content;next=v.nextRead;}
 assert.equal(recovered,full);
 const tail=await r.call('read_file',{path:first.textPath,offset:2,limit:1});assert.match(tail.content,/最后验收目标：可撤销/);
 await writeFile(file,'用户更正：改为不需要撤销');const changed=await r.call('read_document',{path:file});assert.notEqual(changed.textPath,first.textPath);assert.match(changed.content,/不需要撤销/);
});
test('all attachment bodies stay external, and missing derived text can be recreated for saved references',async t=>{
 const scope=await fixture(t),refs=[];
 for(let i=0;i<4;i++)refs.push(await saveAttachment({...scope,name:`part-${i}.txt`,bytes:Buffer.from(`文档${i}`+'内容'.repeat(2000))}));
 const view=await materializeAttachments([{role:'user',content:'全部按需使用',attachments:refs}],scope);
 assert.ok(bytes(view)<22000);assert.equal((JSON.stringify(view).match(/原件：/g)||[]).length,4);
 const {file}=await loadAttachment({...scope,id:refs[0].id}),textPath=path.join(path.dirname(file),'extracted.txt');await rm(textPath);
 await materializeAttachments([{role:'user',content:'继续',attachments:[refs[0]]}],scope);
 assert.equal(await readFile(textPath,'utf8'),'文档0'+'内容'.repeat(2000));
});
test('real HTTP turn executes bounded source reads, writes the artifact, then resumes saved user constraints',async t=>{
 const {createServer}=await import('node:http'),{startDeepSeekTurn}=await import('./deepseek-run.js');
 const scope=await fixture(t),r=await runtime(t,scope),full='一般背景\n'.repeat(60000)+'TARGET patients=17 withdrawal=true\n';
 const ref=await saveAttachment({...scope,name:'需求.txt',bytes:Buffer.from(full)}),{file}=await loadAttachment({...scope,id:ref.id}),textPath=path.join(path.dirname(file),'extracted.txt');
 const requests=[],saves=[];let step=0;
 const call=(name,args)=>({id:`call-${++step}`,type:'function',function:{name,arguments:JSON.stringify(args)}});
 const gateway=createServer(async(req,res)=>{try{
  const body=await readRequestText(req);const request=JSON.parse(body);requests.push(request);assert.ok(Buffer.byteLength(body)<90000);
  let message;
  if(requests.length===1){assert.match(body,/color=blue/);assert.doesNotMatch(body,/一般背景/);message={tool_calls:[call('read_file',{path:textPath,offset:60001,limit:1}),call('read_file',{path:textPath,offset:1,limit:1})]};}
  else if(requests.length===2){assert.match(body,/TARGET patients=17 withdrawal=true/);message={tool_calls:[call('exec_command',{command:`python3 -c 'import json;json.dump({"schema":2,"color":"blue","patients":17,"withdrawal":True},open("result.json","w"))'`})]};}
  else if(requests.length===3)message={content:'已实际写入 result.json，保留蓝色更正与退出能力。'};
  else if(requests.length===4){assert.match(body,/color=blue/);message={tool_calls:[call('read_file',{path:'result.json',offset:1,limit:1})]};}
  else message={content:'已重新读取核对，schema=2、color=blue、patients=17、withdrawal=true。'};
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:200,completion_tokens:10}}));
 }catch(error){res.writeHead(400);res.end(JSON.stringify({error:{message:error.message}}));}});
 await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>gateway.close(resolve)));
 const durable=[{role:'user',content:'旧版schema=1 color=red。更正：schema=2 color=blue；按TARGET写result.json，保留withdrawal。',attachments:[ref]}];
 const factory=async()=>({...r,systemPrompt:'执行当前用户要求；资料目录按需读取。',tools:r.tools.filter(t=>['read_file','exec_command'].includes(t.function.name)),hooks:async()=>({}),saveDialogue:async(_,m)=>saves.push(structuredClone(m)),loadDialogue:async()=>saves.at(-1)});
 const options={cwd:scope.projectRoot,waitForCompletion:true,runtimeFactory:factory,historyPolicy:'full',environment:{MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${gateway.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:''}};
 const first=await startDeepSeekTurn({...options,messages:await materializeAttachments(durable,scope),dialogueContext:durable});
 assert.equal(first.status,'completed',first.error?.message);assert.deepEqual(JSON.parse(await readFile(path.join(scope.projectRoot,'result.json'),'utf8')),{schema:2,color:'blue',patients:17,withdrawal:true});
 assert.deepEqual(saves.at(-1)[0],durable[0]);assert.doesNotMatch(JSON.stringify(saves),/一般背景/);
 const resumed=await startDeepSeekTurn({...options,threadId:first.threadId,prompt:'续接之前约定，用工具核对result.json。'});
 assert.equal(resumed.status,'completed',resumed.error?.message);assert.match(resumed.output,/color=blue/);assert.equal(requests.length,5);
 assert.equal(first.timing.summaryRequests?.length||0,0);assert.equal(resumed.timing.summaryRequests?.length||0,0);
});
