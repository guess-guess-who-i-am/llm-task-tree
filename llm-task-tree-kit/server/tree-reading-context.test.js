import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createTreeReadingStore,TREE_READING_OUTLINE} from './tree-reading.js';
import {buildReadingContext,READING_CONTEXT_LIMIT} from './reading-context.js';

const tree={id:'method',path:'task-tree.md',title:'计分方法'};
const text=`## ROOT - 情绪报告
- Problem: 如何解释多维结果？
## CONCEPT - 构念与维度
- Approach: 本人回答按量表计分。
## MEASURE - 原始计分
- SubtreeFile: subtrees/measure.md
# Edges
## E1
- Endpoints: CONCEPT, MEASURE
`;
const child=`## MEASURE - 原始计分
- Approach: 保留原始选项。
## SCALE - 完整维度定义
- Approach: 两维为活力和疲乏，逐维求和，共享项目不去重。
- Output: 真实成员及缺题规则见research/量表/instrument.json。
# Edges
## E2
- Endpoints: MEASURE, SCALE
`;
const answer={title:'从回答到计分',sections:TREE_READING_OUTLINE.map(({id,title})=>({id,title,markdown:'当前章节 '+id,sourceRefs:['task-tree.md#CONCEPT'],dependsOn:[]}))};
async function fixture(t,complete){
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-context-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'subtrees'));await mkdir(path.join(root,'research/量表'),{recursive:true});
 await writeFile(path.join(root,tree.path),text);await writeFile(path.join(root,'subtrees/measure.md'),child);
 await writeFile(path.join(root,'research/量表/instrument.json'),JSON.stringify({dimensions:[{name:'活力',items:['A','B']}],missing:'缺一题则该维度无分'}));
 return {root,store:createTreeReadingStore({projectRoot:root,complete})};
}
test('partial generation sees definitions outside old citations, full article and actual cited JSON',async t=>{
 let calls=0;const {store}=await fixture(t,async messages=>{
  const p=JSON.parse(messages[1].content);if(++calls===1)return {text:JSON.stringify(answer)};
  assert.ok(p.sources.some(s=>s.nodeId==='SCALE'),'a previous omission cannot permanently hide the definition');
  assert.equal(p.chapters.length,6,'a local rewrite reads the complete surrounding article');
  assert.match(p.evidence.find(e=>e.path==='research/量表/instrument.json')?.content||'',/缺一题则该维度无分/);
  return {text:JSON.stringify({sections:[{...answer.sections[2],markdown:'活力按A、B求和。',sourceRefs:['subtrees/measure.md#SCALE']}]})};
 });
 const before=await store.generate(tree,{revision:0});const after=await store.generate(tree,{revision:1,sectionId:'concepts'});
 assert.equal(after.sections[2].markdown,'活力按A、B求和。');
 for(const s of before.sections)if(s.id!=='concepts')assert.deepEqual(after.sections.find(n=>n.id===s.id),s);
});
test('discussion context is tree-owned, covers surrounding chapters and reports unread references honestly',async t=>{
 const {root,store}=await fixture(t,async()=>({text:JSON.stringify(answer)}));await store.generate(tree,{revision:0});
 await symlink('/etc/hosts',path.join(root,'research/blocked.txt'));
 await writeFile(path.join(root,'task-tree.md'),text.replace('- Approach: 本人回答按量表计分。','- Approach: 本人回答按量表计分。\n- Notes: research/missing.md、research/blocked.txt、../outside.txt、research/credentials.json'));
 await writeFile(path.join(root,'research/credentials.json'),'DO-NOT-READ');
 const p=await store.discussionContext(tree,'concepts');
 assert.equal(p.chapters.length,6);assert.match(JSON.stringify(p),/缺一题则该维度无分/);
 assert.ok(p.evidence.some(e=>e.path==='research/missing.md'&&e.status==='unread'));
 assert.ok(p.evidence.some(e=>e.path==='research/blocked.txt'&&e.status==='unread'));
 assert.ok(!JSON.stringify(p).includes('DO-NOT-READ'));
 await assert.rejects(store.discussionContext(tree,'unknown'),/章节不存在/);
 assert.equal((await store.get(tree)).revision,1,'context inspection never edits or generates prose');
});
test('evidence content changes mark citing chapters stale and concurrent evidence changes refuse stale publication',async t=>{
 let count=0,changed=false;const {root,store}=await fixture(t,async()=>{
  if(++count>1&&!changed){changed=true;await writeFile(path.join(root,'research/量表/instrument.json'),'{"changed":"during generation"}');}
  return {text:JSON.stringify(count===1?{...answer,sections:answer.sections.map(s=>({...s,sourceRefs:['subtrees/measure.md#SCALE']}))}:{sections:[{...answer.sections[2],sourceRefs:['subtrees/measure.md#SCALE']}]})};
 });
 await store.generate(tree,{revision:0});
 await writeFile(path.join(root,'research/量表/instrument.json'),'{"changed":"before generation"}');
 assert.ok((await store.get(tree)).sections.every(s=>s.stale),'source files are part of freshness');
 await assert.rejects(store.generate(tree,{revision:1,sectionId:'concepts'}),/来源.*变化/);
 assert.equal((await store.get(tree)).revision,1);
});
test('explicit source selection remains respected by later updates and annotations',async t=>{
 let count=0;const {store}=await fixture(t,async messages=>{
  const p=JSON.parse(messages[1].content);assert.deepEqual(p.sources.map(s=>s.key),['task-tree.md#CONCEPT']);
  return {text:JSON.stringify(++count===1?answer:{sections:[answer.sections[2]]})};
 });
 await store.generate(tree,{revision:0,sourceKeys:['task-tree.md#CONCEPT']});
 await store.generate(tree,{revision:1,sectionId:'concepts'});
 assert.deepEqual((await store.discussionContext(tree,'concepts')).sources.map(s=>s.key),['task-tree.md#CONCEPT']);
});
test('budget omits whole sources with an explicit receipt instead of truncating or inventing absence',async()=>{
 const sources=Array.from({length:80},(_,i)=>({key:`task-tree.md#N${i}`,nodeId:`N${i}`,file:'task-tree.md',title:`概念${i}`,fields:{Notes:`完整资料${i}：`+'知识'.repeat(2000)},references:[],relations:[]}));
 const p=await buildReadingContext({projectRoot:os.tmpdir(),tree,sources,chapters:[],targetIds:[],preferredKeys:['task-tree.md#N79']});
 assert.ok(JSON.stringify(p).length<=READING_CONTEXT_LIMIT);assert.equal(p.sources[0].nodeId,'N79');
 assert.equal(p.sourceIndex.length,80);assert.ok(p.coverage.omittedSources.length>0);
 for(const s of p.sources)assert.equal(s.fields.Notes,sources.find(n=>n.key===s.key).fields.Notes);
 assert.equal(p.coverage.includedSources+p.coverage.omittedSources.length,80);
});
test('large cited files have previews and read keys without hiding other complete definitions',async t=>{
 let payload;const {root,store}=await fixture(t,async messages=>{payload=JSON.parse(messages[1].content);return {text:JSON.stringify(answer)};});
 await writeFile(path.join(root,'research/large.json'),JSON.stringify({rows:'x'.repeat(140000)}));
 await writeFile(path.join(root,'subtrees/measure.md'),child.replace('research/量表/instrument.json','research/large.json、research/量表/instrument.json'));
 await store.generate(tree,{revision:0});
 assert.equal(payload.evidence.find(e=>e.path==='research/large.json').status,'preview');
 assert.ok(payload.evidence.find(e=>e.path==='research/large.json').preview);
 assert.equal(payload.evidence.find(e=>e.path==='research/large.json').readKey,'file:research/large.json');
 assert.equal(payload.evidence.find(e=>e.path==='research/量表/instrument.json').status,'read');
 assert.equal(payload.evidence.find(e=>e.path==='research/large.json').content,undefined);
});
