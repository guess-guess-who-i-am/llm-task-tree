import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createTreeReadingStore,readingSources,TREE_READING_PROMPT,TREE_READING_OUTLINE} from './tree-reading.js';

const tree={id:'method',path:'task-tree.md',title:'预约设计'};
const source=`# LLM Task Graph
## ROOT - 避免重复预约
- Position: 100, 100
- Problem: 两人同时约同一时段怎么办？
- Approach: 因为两人可能同时提交，所以原子占用时段，只有一人成功。
## SLOT - 时段占用
- Problem: 如何保证只有一人成功？
- Notes: 保存时用唯一约束实现原子占用；失败者选择其它时段。
## RETRY - 重试设计
- Problem: 网络重试会否重复创建预约？
- Approach: 使用请求编号识别重复请求。
# GraphState
- Current: ROOT
- Next: ROOT
# Edges
## E1 - 由冲突引出原子占用
- Endpoints: ROOT, SLOT
`;
const chapter=(id,title,markdown,refs,dependsOn=[])=>({id,title,markdown,sourceRefs:refs,dependsOn});
const initial={title:'为什么预约必须原子占用',sections:TREE_READING_OUTLINE.map(({id,title})=>{
 const detail={
  problem:chapter(id,title,'小李与小王同时申请九点的时段。要解决的是并发冲突，而不只是刷新页面。',['task-tree.md#ROOT']),
  method:chapter(id,title,'因为“先查询、再保存”之间会被插入另一次请求，所以保存时原子占用时段。失败者重新选择。',['task-tree.md#SLOT'],['problem']),
  application:chapter(id,title,'使用同一请求编号识别重试，避免重复预约。',['task-tree.md#RETRY'])
 };return detail[id]||chapter(id,title,'预约设计的相关说明。',['task-tree.md#RETRY']);
})};
async function fixture(t,complete=async()=>({text:JSON.stringify(initial)})){
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-test-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),source);
 return {root,store:createTreeReadingStore({projectRoot:root,complete})};
}
test('opening is model-free, initial document persists across store restart and stays tree-owned',async t=>{
 let calls=0;const {root,store}=await fixture(t,async messages=>{calls++;const payload=JSON.parse(messages[1].content);assert.equal(payload.sources.length,3);assert.ok(!JSON.stringify(payload).includes('Position'));return {text:JSON.stringify(initial)};});
 assert.equal((await store.get(tree)).revision,0);assert.equal(calls,0);
 const saved=await store.generate(tree,{revision:0});assert.equal(calls,1);assert.equal(saved.sections.length,6);assert.ok(saved.sections.every(section=>!section.stale));
 const restarted=createTreeReadingStore({projectRoot:root,complete:()=>assert.fail('read must not call model')});
 assert.equal((await restarted.get(tree)).sections[3].markdown,initial.sections[3].markdown);
 await writeFile(path.join(root,'other.md'),source.replace('ROOT','DIFFERENT'));
 assert.equal((await restarted.get({id:'other',path:'other.md',title:'其它树'})).sections.length,0);
});
test('node and logical link changes mark only related chapters and downstream arguments',async t=>{
 const {root,store}=await fixture(t);await store.generate(tree,{revision:0});
 await writeFile(path.join(root,'task-tree.md'),source.replace('100, 100','300, 200').replace('- Next: ROOT','- Next: SLOT'));
 assert.ok((await store.get(tree)).sections.every(section=>!section.stale),'layout and execution focus are irrelevant');
 await writeFile(path.join(root,'task-tree.md'),source.replace('两人同时约同一时段怎么办？','三人同时约同一时段怎么办？'));
 assert.deepEqual((await store.get(tree)).sections.map(section=>section.stale),[true,false,false,true,false,false]);
 await writeFile(path.join(root,'task-tree.md'),source.replace('由冲突引出原子占用','原子占用回应冲突'));
 assert.deepEqual((await store.get(tree)).sections.map(section=>section.stale),[true,false,false,true,false,false]);
});
test('targeted update preserves unrelated chapters byte for byte and manual prose is never silently certified',async t=>{
 let calls=0;const {root,store}=await fixture(t,async messages=>{
  const payload=JSON.parse(messages[1].content);calls++;
  if(calls===1)return {text:JSON.stringify(initial)};
  assert.deepEqual(payload.targetIds,['method']);assert.equal(payload.sources.length,3);assert.equal(payload.sources[0].nodeId,'SLOT');
  assert.ok(payload.chapters.some(s=>s.id==='problem'),'argument context is available');
  return {text:JSON.stringify({sections:[{...initial.sections[3],markdown:'保存时由数据库原子地占用时段；重复请求会明确失败。'}]})};
 });
 const before=await store.generate(tree,{revision:0});
 await writeFile(path.join(root,'task-tree.md'),source.replace('保存时用唯一约束','由数据库在保存时用唯一约束'));
 const edited=await store.edit(tree,{revision:1,sectionId:'method',title:'我改的标题',markdown:'手工编辑仍需核对变动的来源'});
 assert.equal(edited.sections[3].stale,true);
 const after=await store.generate(tree,{revision:2,sectionId:'method'});
 assert.equal(JSON.stringify(after.sections[0]),JSON.stringify(before.sections[0]));assert.equal(JSON.stringify(after.sections[5]),JSON.stringify(before.sections[5]));assert.equal(after.sections[3].stale,false);
});
test('conflicting edits and changed sources during generation preserve saved work',async t=>{
 let release,started;const ready=new Promise(resolve=>started=resolve);let count=0;
 const {root,store}=await fixture(t,async()=>{if(++count===1)return {text:JSON.stringify(initial)};started();await new Promise(resolve=>release=resolve);return {text:JSON.stringify({sections:[initial.sections[3]]})};});
 await store.generate(tree,{revision:0});
 await assert.rejects(store.edit(tree,{revision:0,sectionId:'problem',title:'旧',markdown:'不能覆盖'}),{status:409});
 const pending=store.generate(tree,{revision:1,sectionId:'method'});await ready;
 await writeFile(path.join(root,'task-tree.md'),source.replace('唯一约束','数据库唯一约束'));release();
 await assert.rejects(pending,{status:409});assert.equal((await store.get(tree)).revision,1);
});
test('bad model output, invented sources, reordered patches and cancellation preserve old document',async t=>{
 let response=initial;const {store}=await fixture(t,async()=>({text:typeof response==='string'?response:JSON.stringify(response)}));
 await store.generate(tree,{revision:0});
 for(const wrong of ['not JSON',{sections:[{...initial.sections[3],sourceRefs:['other.md#ROOT']}]},{sections:[initial.sections[0]]}]){
  response=wrong;await assert.rejects(store.generate(tree,{revision:1,sectionId:'method'}));assert.equal((await store.get(tree)).revision,1);
 }
 response={sections:[initial.sections[3]]};const controller=new AbortController();controller.abort();
 await assert.rejects(store.generate(tree,{revision:1,sectionId:'method'},{signal:controller.signal}));assert.equal((await store.get(tree)).revision,1);
});
test('linked subtrees replace folded stubs without reading unrelated trees; deleted sources remain visible',async t=>{
 const {root}=await fixture(t);await mkdir(path.join(root,'subtrees'));
 await writeFile(path.join(root,'task-tree.md'),source.replace('## SLOT - 时段占用','## SLOT - 时段占用\n- SubtreeFile: subtrees/slot.md'));
 await writeFile(path.join(root,'subtrees/slot.md'),'## SLOT - 原子占用\n- Notes: 完整子树定义\n## B - 数据库唯一约束\n- Problem: 如何拒绝重复时段？\n');
 const material=await readingSources(root,tree);assert.equal(material.sources.filter(s=>s.nodeId==='SLOT').length,1);
 assert.equal(material.sources.find(s=>s.nodeId==='SLOT').file,'subtrees/slot.md');assert.ok(material.sources.find(s=>s.nodeId==='SLOT').relations.length);
});
test('manual new chapters and source association permit incremental topic growth without a full rewrite',async t=>{
 const {store}=await fixture(t);const saved=await store.generate(tree,{revision:0});
 const next=await store.edit(tree,{revision:1,newSection:true,title:'适用边界',markdown:'这里还需要说明取消预约后的时段释放。',sourceRefs:['task-tree.md#ROOT']});
 assert.equal(next.sections.length,7);assert.deepEqual(next.sections.slice(0,6),saved.sections);
 await assert.rejects(store.edit(tree,{revision:2,newSection:true,title:'无来源',markdown:'缺少来源',sourceRefs:[]}));
 assert.equal((await store.get(tree )).sections.length,7);
});
test('writing contract asks for causal exposition, concrete examples and explicit evidence gaps',()=>{
 for(const pattern of [/不要简单按编号拼贴/,/定义→小例子→计算方法→现实意义/,/不要跳步/,/不能编造公式/,/局部更新只返回/])assert.match(TREE_READING_PROMPT,pattern);
});
