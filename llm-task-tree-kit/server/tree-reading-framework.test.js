import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createTreeReadingStore,readingSources,TREE_READING_PROMPT} from './tree-reading.js';
const tree={id:'method',path:'task-tree.md',title:'剥离算法'};
const source='# LLM Task Graph\n## ROOT - 理解剥离算法\n- Problem: 怎样找出互相支撑的节点？\n- Input: 一个无向图和整数k。\n- Output: 所有节点度至少为k的最大诱导子图。\n- Approach: 反复移除当前度小于k的节点，并更新邻居度数。\n- CurrentResult: 已给设计，尚无性能测量。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const outline=[['problem','问题定义'],['objective','算法目标与优化方向'],['concepts','关键概念与数学定义'],['method','算法推导与步骤'],['complexity','算法复杂度与注意事项'],['application','现实意义与使用场景']];
const response={title:'从互相支撑到反复剥离',sections:outline.map(([id,title],i)=>({id,title,markdown:'设计讲解 '+id,sourceRefs:['task-tree.md#ROOT'],dependsOn:i?[outline[i-1][0]]:[]}))};
async function fixture(t,complete=async()=>({text:JSON.stringify(response)})){
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-framework-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,tree.path),source);
 return {root,store:createTreeReadingStore({projectRoot:root,complete})};
}
test('reading material retains real inputs and outputs needed to explain algorithm goals',async t=>{
 const {root}=await fixture(t);const {sources}=await readingSources(root,tree);
 assert.equal(sources[0].fields.Input,'一个无向图和整数k。');assert.equal(sources[0].fields.Output,'所有节点度至少为k的最大诱导子图。');
});
test('initial generation receives the ordered six-part framework and complete teaching constraints',async t=>{
 const {store}=await fixture(t,async messages=>{
  const payload=JSON.parse(messages[1].content);
  assert.deepEqual(payload.outline.map(s=>[s.id,s.title]),outline);
  for(const phrase of ['4.1','4.2','4.3','4.4','4.5','最好、平均、最坏','≤ 3','≤ 5','生成函数','超额度分布','k-shell','避免使用表格','没有显式优化目标'])assert.ok(messages[0].content.includes(phrase),phrase);
  return {text:JSON.stringify(response)};
 });
 const saved=await store.generate(tree,{revision:0});assert.deepEqual(saved.sections.map(s=>[s.id,s.title]),outline);assert.equal(saved.needsFrameworkUpdate,false);
});
test('saved old-style explanation is readable but offers explicit reframing without a source change',async t=>{
 let calls=0,payload;const {root,store}=await fixture(t,async messages=>{calls++;payload=JSON.parse(messages[1].content);return {text:JSON.stringify(response)};});
 await store.generate(tree,{revision:0});
 const file=path.join(root,'.task-tree-reading',(await readdir(path.join(root,'.task-tree-reading')))[0]);
 const old=JSON.parse(await readFile(file,'utf8'));delete old.styleHash;old.sections=old.sections.slice(0,2);old.sections[0].markdown='用户原有的详细说明';await writeFile(file,JSON.stringify(old));
 const untouched=await readFile(file,'utf8');const before=await store.get(tree);
 assert.equal(calls,1);assert.equal(before.needsFrameworkUpdate,true);assert.equal(before.sections[0].markdown,'用户原有的详细说明');assert.equal(await readFile(file,'utf8'),untouched);
 const after=await store.generate(tree,{revision:1});assert.equal(calls,2);assert.deepEqual(payload.targetIds,[]);assert.ok(payload.chapters.some(c=>c.markdown==='用户原有的详细说明'));
 assert.equal(after.sections.length,6);assert.equal(after.needsFrameworkUpdate,false);
});
test('a failed reframe keeps every saved paragraph and does not automatically repeat model calls',async t=>{
 let calls=0;const {root,store}=await fixture(t,async()=>{calls++;return {text:JSON.stringify(response)};});await store.generate(tree,{revision:0});
 const file=path.join(root,'.task-tree-reading',(await readdir(path.join(root,'.task-tree-reading')))[0]);const old=JSON.parse(await readFile(file,'utf8'));delete old.styleHash;await writeFile(file,JSON.stringify(old));
 const before=await readFile(file,'utf8');
 const failing=createTreeReadingStore({projectRoot:root,complete:async()=>{calls++;throw Error('test provider unavailable');}});
 await assert.rejects(failing.generate(tree,{revision:1}),/test provider/);assert.equal(await readFile(file,'utf8'),before);assert.equal(calls,2);
});
test('once reframed, an explicit single-section update keeps unrelated prose and its ids unchanged',async t=>{
 const {store}=await fixture(t,async messages=>{const payload=JSON.parse(messages[1].content);return {text:JSON.stringify(payload.targetIds.length?{sections:response.sections.filter(s=>payload.targetIds.includes(s.id)).map(s=>({...s,markdown:'新例子：三个节点构成链。'}))}:response)};});
 const before=await store.generate(tree,{revision:0});const after=await store.generate(tree,{revision:1,sectionId:'concepts'});
 for(const section of before.sections)if(section.id!=='concepts'){const next=after.sections.find(s=>s.id===section.id);assert.equal(next.markdown,section.markdown);assert.equal(next.id,section.id);assert.deepEqual(next.sourceHashes,section.sourceHashes);assert.deepEqual(next.dependencyHashes,section.dependencyHashes);}
 assert.equal(after.sections.find(s=>s.id==='method').stale,true,'changed premise must mark dependent prose for review');
 assert.equal(after.needsFrameworkUpdate,false);
});

test('full generation normalizes chapter ordering and titles without inventing missing chapters',async t=>{
 let value={...response,sections:[...response.sections].reverse().map(s=>({...s,title:'模型随意起名'}))};
 const {store}=await fixture(t,async()=>({text:JSON.stringify(value)}));
 const saved=await store.generate(tree,{revision:0});assert.deepEqual(saved.sections.map(s=>[s.id,s.title]),outline);
 value={...response,sections:response.sections.slice(0,5)};
 const {store:bad}=await fixture(t,async()=>({text:JSON.stringify(value)}));
 await assert.rejects(bad.generate(tree,{revision:0}),/六部分/);assert.equal((await bad.get(tree)).revision,0);
});
test('single-section work on an old article does not certify the whole framework as updated',async t=>{
 const {root,store}=await fixture(t,async messages=>{const payload=JSON.parse(messages[1].content);return {text:JSON.stringify(payload.targetIds.length?{sections:response.sections.filter(s=>payload.targetIds.includes(s.id))}:response)};});
 await store.generate(tree,{revision:0});
 const file=path.join(root,'.task-tree-reading',(await readdir(path.join(root,'.task-tree-reading')))[0]);const old=JSON.parse(await readFile(file,'utf8'));delete old.styleHash;await writeFile(file,JSON.stringify(old));
 const updated=await store.generate(tree,{revision:1,sectionId:'concepts'});assert.equal(updated.needsFrameworkUpdate,true);
});

test('generation and local revision request direct prose without mandatory defensive reading reports',async t=>{
 const prompts=[];const {store}=await fixture(t,async messages=>{
  prompts.push(messages[0].content);const payload=JSON.parse(messages[1].content);
  return {text:JSON.stringify(payload.targetIds.length?{sections:response.sections.filter(s=>payload.targetIds.includes(s.id))}:response)};
 });
 await store.generate(tree,{revision:0});await store.generate(tree,{revision:1,sectionId:'method'});
 assert.equal(prompts.length,2);
 for(const prompt of prompts){
  assert.match(prompt,/直接讲问题、方法、理由和例子/);
  assert.match(prompt,/不写免责声明、能力声明、自我辩护或读取过程汇报/);
  assert.match(prompt,/只说明会改变结论或使用方式的关键缺口/);
  assert.match(prompt,/同一限制只在最相关的位置说明一次/);
  assert.match(prompt,/删去待更新章节中重复的防御性文字/);
  assert.doesNotMatch(prompt,/必须说明本次未读取及具体出处/);
  assert.match(prompt,/不能编造公式/);
  assert.match(prompt,/reading_search\/reading_read/);
 }
});
