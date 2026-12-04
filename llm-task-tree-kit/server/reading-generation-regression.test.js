import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createTreeReadingStore,TREE_READING_OUTLINE} from './tree-reading.js';
import {completeWithReading,parseReadingRequest} from './reading-library.js';
const request={tool:'reading_batch',requests:[{tool:'reading_read',key:'node:task-tree.md#ROOT',offset:0,limit:5000}]};
const json=JSON.stringify(request);
for(const separator of ['', ' \n ب tool response?'])test('duplicate identical reading requests execute once: '+JSON.stringify(separator),async()=>{
 let rounds=0,executions=0;
 const result=await completeWithReading({messages:[{role:'system',content:'整理讲解'},{role:'user',content:'资料'}],library:{execute:async r=>{executions++;assert.deepEqual(r,request);return {content:'已读原文'};}},complete:async messages=>{
  if(++rounds===1)return {text:json+separator+json};assert.match(messages.at(-1).content,/已读原文/);return {text:'最终文章'};
 }});assert.equal(result.text,'最终文章');assert.equal(executions,1);assert.equal(rounds,2);
});
test('ambiguous or embedded requests are never selected from prose or article JSON',()=>{
 assert.equal(parseReadingRequest(json+JSON.stringify({...request,requests:[]})),null);
 assert.equal(parseReadingRequest(JSON.stringify({sections:[{markdown:json}]})),null);
 assert.equal(parseReadingRequest('说明：'+json),null);
 assert.equal(parseReadingRequest(json+' trailing prose'),null);
});
for(const split of [false,true])test('31 selected sources allow a coherent six-section report with relevant subset; split='+split,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-generation-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const keys=Array.from({length:31},(_,i)=>`task-tree.md#N${i}`);
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n'+keys.map((_,i)=>`## N${i} - 方案${i}\n- Problem: 问题${i}\n- Approach: 方法${i}。${'具体证据'.repeat(80)}\n`).join('')+'# GraphState\n- Current: N0\n- Next: N0\n# Edges\n');
 const tree={id:'method',title:'案例比较',path:'task-tree.md'};let calls=0;
 const store=createTreeReadingStore({projectRoot:root,complete:async messages=>{
  calls++;const payload=JSON.parse(messages[1].content);
  if(split&&!payload.targetIds.length)throw Object.assign(Error('truncated'),{code:'UI_SUMMARY_INCOMPLETE',finishReason:'length'});
  const sections=(payload.targetIds.length?TREE_READING_OUTLINE.filter(s=>payload.targetIds.includes(s.id)):TREE_READING_OUTLINE).map(s=>({...s,markdown:'不同方法共同解决同一类问题，按原始证据解释重点，不逐条堆砌目录。',sourceRefs:[payload.sources[0].key],dependsOn:[]}));
  return {text:JSON.stringify({title:tree.title,sections})};
 }});
 const created=await store.createReport(tree,{title:'国外精神疾病的做法',focus:'比较方案解决什么问题',sourceKeys:keys}),owner={...tree,reportId:created.reportId};
 const doc=await store.generate(owner,{revision:0});assert.equal(doc.sections.length,6);assert.equal(doc.revision,1);assert.equal(doc.uncoveredSources.length,30);assert.equal(doc.sourceScope.length,31);assert.equal(doc.needsScopeUpdate,false);assert.equal(calls,split?7:1,'uncited nodes never trigger a format-repair loop');
});

test('mixed read request and invented receipt is corrected at reading boundary, never used as evidence',async()=>{
 let calls=0,executions=0;const invented='SELF INVENTED RECEIPT';
 const result=await completeWithReading({messages:[{role:'system',content:'整理讲解'},{role:'user',content:'实际资料'}],library:{execute:async r=>{executions++;assert.deepEqual(r,request);return {content:'HOST VERIFIED RECEIPT'};}},complete:async messages=>{
  calls++;
  if(calls===1)return {text:json+' user '+JSON.stringify({results:[{content:invented}]})};
  if(calls===2){assert.match(messages.at(-1).content,/单个/);assert.ok(!JSON.stringify(messages).includes(invented));return {text:json};}
  assert.match(messages.at(-1).content,/HOST VERIFIED RECEIPT/);return {text:'最终文章'};
 }});
 assert.equal(result.text,'最终文章');assert.equal(executions,1);assert.equal(calls,3);
});
test('reading protocol correction is bounded and never executes ambiguous operations',async()=>{
 let calls=0,executions=0;
 const result=await completeWithReading({messages:[{role:'system',content:'整理讲解'}],library:{execute:async()=>{executions++;return {};}},complete:async()=>{calls++;return {text:json+' trailing prose'};}});
 assert.equal(executions,0);assert.equal(calls,3);assert.equal(result.text,json+' trailing prose');
});

test('mixed tool output recovers to a saved report without restarting the article or inventing evidence',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-protocol-save-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 方法\n- Problem: 怎样解释方法？\n- Approach: 先说明问题，再展示例子。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const tree={id:'method',title:'方法',path:'task-tree.md'};let calls=0;
 const store=createTreeReadingStore({projectRoot:root,complete:async messages=>{
  calls++;const payload=JSON.parse(messages[1].content);assert.deepEqual(payload.targetIds,[]);
  if(calls===1)return {text:json+' invalid separator '+JSON.stringify({results:[{content:'invented result'}]})};
  if(calls===2){assert.ok(!JSON.stringify(messages).includes('invented result'));return {text:json};}
  assert.equal(calls,3);assert.match(messages.at(-1).content,/先说明问题/);
  return {text:JSON.stringify({title:'方法',sections:TREE_READING_OUTLINE.map(s=>({...s,markdown:'从问题出发，用实际方法和小例子解释。',sourceRefs:['task-tree.md#ROOT'],dependsOn:[]}))})};
 }});
 const doc=await store.generate(tree,{revision:0});assert.equal(doc.sections.length,6);assert.equal(doc.revision,1);assert.equal((await store.get(tree)).revision,1);assert.equal(calls,3);
});
