import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createTreeReadingStore,TREE_READING_OUTLINE} from './tree-reading.js';
import {createReadingLibrary,completeWithReading} from './reading-library.js';

const tree={id:'method',title:'检索计分规则',path:'task-tree.md'};
const answer={title:tree.title,sections:TREE_READING_OUTLINE.map(s=>({...s,markdown:'按真实规则解释',sourceRefs:['task-tree.md#ROOT'],dependsOn:[]}))};
async function fixture(t,complete){
 const root=await mkdtemp(path.join(os.tmpdir(),'reading-discovery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'research'));
 await writeFile(path.join(root,tree.path),'## ROOT - 计分\n- Problem: 如何计分？\n- Output: 规则见 research/large.json。\n');
 const content=JSON.stringify({intro:'背景'.repeat(60000),rule:'深层规则：缺题不插补，结果为无分',tail:'😀尾部'.repeat(9000)});
 await writeFile(path.join(root,'research/large.json'),content);
 return {root,content,store:createTreeReadingStore({projectRoot:root,complete})};
}
test('large evidence is discoverable, searchable and readable through the actual generation loop',async t=>{
 let round=0,first;const {store}=await fixture(t,async messages=>{
  round++;if(round===1){first=JSON.parse(messages[1].content);
   assert.ok(first.evidence.find(e=>e.path==='research/large.json')?.preview,'large files need a readable preview');
   return {text:JSON.stringify({tool:'reading_search',query:'深层规则'})};
  }
  if(round===2){const result=JSON.parse(messages.at(-1).content);const hit=result.hits[0];assert.ok(hit,'search must scan beyond the preview and former 128 KiB cut-off');
   return {text:JSON.stringify({tool:'reading_read',key:hit.key,offset:hit.offset,limit:2048})};
  }
  assert.match(messages.at(-1).content,/缺题不插补/);return {text:JSON.stringify(answer)};
 });
 await store.generate(tree,{revision:0});assert.equal(round,3);assert.ok(JSON.stringify(first).length<64000);
});
test('a discussion session can page every byte of a large UTF-8 file, search omitted node fields, and enforce source ownership',async t=>{
 const {root,content,store}=await fixture(t,async()=>({text:JSON.stringify(answer)}));await store.generate(tree,{revision:0});
 const detail='节点材料'.repeat(30000)+'节点末尾的真实规则';
 await writeFile(path.join(root,tree.path),`## ROOT - 计分\n- Problem: 如何计分？\n- Output: research/large.json\n## DETAIL - 长资料\n- Notes: ${detail}\n`);
 const session=await store.discussionSession(tree,'concepts');assert.ok(session.context.library);
 const hits=await session.library.execute({tool:'reading_search',query:'节点末尾的真实规则'});assert.ok(hits.hits.some(h=>h.key==='node:task-tree.md#DETAIL'));
 let offset=0,result='';do{const page=await session.library.execute({tool:'reading_read',key:'file:research/large.json',offset,limit:16384});assert.ok(!page.error);result+=page.content;offset=page.nextOffset;}while(offset!==null);
 assert.equal(result,content);assert.ok(!result.includes('�'));
 assert.ok((await session.library.execute({tool:'reading_read',key:'file:../outside.txt'})).error);
 assert.ok((await session.library.execute({tool:'reading_read',key:'node:trees/other.md#ROOT'})).error);
 await writeFile(path.join(root,'research/large.json'),'changed');
 assert.match((await session.library.execute({tool:'reading_read',key:'file:research/large.json'})).error,/变化/);
});
test('invalid read arguments can be corrected by the model without ending generation',async t=>{
 let round=0;const {store}=await fixture(t,async messages=>{
  if(++round===1)return {text:'{"tool":"reading_read","key":"file:research/large.json","offset":-1}'};
  if(round===2){assert.ok(JSON.parse(messages.at(-1).content).error);return {text:'{"tool":"reading_read","key":"file:research/large.json","offset":0,"limit":100}'};}
  assert.ok(JSON.parse(messages.at(-1).content).content);return {text:JSON.stringify(answer)};
 });await store.generate(tree,{revision:0});assert.equal(round,3);
});

test('catalogue pages expose all omitted nodes and chapters and batch reads preserve exact Unicode text',async()=>{
 const sources=Array.from({length:130},(_,i)=>({key:'tree.md#N'+i,title:'节点'+i,fields:{Notes:'😀原文'+i+'主题'.repeat(1000)},references:[]}));
 const library=createReadingLibrary({projectRoot:os.tmpdir(),sources,chapters:[{id:'method',title:'方法',markdown:'章节😀正文',sourceRefs:[]}]}),keys=[];
 let offset=0;do{const p=await library.execute({tool:'reading_catalog',offset,limit:17});keys.push(...p.entries.map(e=>e.key));offset=p.nextOffset;}while(offset!==null);
 assert.equal(new Set(keys).size,131);assert.ok(keys.includes('node:tree.md#N129'));assert.ok(keys.includes('chapter:method'));
 const b=await library.execute({tool:'reading_batch',requests:[{tool:'reading_read',key:'node:tree.md#N129',limit:16384},{tool:'reading_read',key:'chapter:method',limit:16384}]});
 assert.equal(b.results[1].content,'章节😀正文');assert.ok(!b.results[0].content.includes('�'));
 const end=await library.execute({tool:'reading_read',key:'chapter:method',offset:Buffer.byteLength('章节😀正文'),limit:1});assert.equal(end.content,'');assert.equal(end.nextOffset,null);
 assert.ok((await library.execute({tool:'reading_read',key:'chapter:method',offset:1,limit:1})).error);
});

test('search continuation scans past its bounded window and can find later occurrences in the same source',async t=>{
 const {root,store}=await fixture(t,async()=>({text:JSON.stringify(answer)}));await store.generate(tree,{revision:0});
 await writeFile(path.join(root,'research/large.json'),'x'.repeat(2300000)+'后半部规则：保留原始分数'+'y'.repeat(1000)+'后半部规则：第二条');
 const session=await store.discussionSession(tree,'method');
 const first=await session.library.execute({tool:'reading_search',query:'后半部规则'});assert.equal(first.hits.length,0);assert.ok(first.nextCursor);
 const next=await session.library.execute({tool:'reading_search',query:'后半部规则',cursor:first.nextCursor});assert.match(next.hits[0].preview,/保留原始分数/);
 const later=await session.library.execute({tool:'reading_search',query:'后半部规则',cursor:next.hits[0].nextCursor});assert.match(later.hits[0].preview,/第二条/);
});

test('tool errors preserve model recovery, duplicate reads are reused and cancellation stops local reading',async()=>{
 const controller=new AbortController(),library=createReadingLibrary({projectRoot:os.tmpdir(),sources:[],chapters:[],signal:controller.signal});
 let calls=0,executions=0;const wrapped={execute:async request=>{executions++;return library.execute(request);}};
 const response=await completeWithReading({library:wrapped,messages:[{role:'system',content:'回答'},{role:'user',content:'问题'}],complete:async messages=>{
  if(++calls<3)return {text:'{"tool":"reading_read","key":"file:unknown.txt"}'};
  assert.equal(JSON.parse(messages.at(-1).content).alreadyRead,true);return {text:'资料需核实'};
 }});assert.equal(response.text,'资料需核实');assert.equal(executions,1);
 controller.abort(new Error('用户取消'));await assert.rejects(library.execute({tool:'reading_catalog'}),/用户取消/);
});

test('explicitly selected sources cannot be escaped through progressive reads',async t=>{
 const {root,store}=await fixture(t,async()=>({text:JSON.stringify(answer)}));await store.generate(tree,{revision:0,sourceKeys:['task-tree.md#ROOT']});
 await writeFile(path.join(root,'task-tree.md'),'## ROOT - 计分\n- Problem: 如何计分？\n- Output: research/large.json\n## OTHER - 范围外\n- Notes: 不应读取的另一资料\n');
 // Selection of a strict subset is persisted by generation; construct that
 // subset while both source nodes exist, then inspect its discussion session.
 const scoped=createTreeReadingStore({projectRoot:root,complete:async()=>({text:JSON.stringify(answer)})});
 const other={...tree,id:'scoped'};await scoped.generate(other,{revision:0,sourceKeys:['task-tree.md#ROOT']});
 const session=await scoped.discussionSession(other,'concepts');
 assert.ok((await session.library.execute({tool:'reading_read',key:'node:task-tree.md#OTHER'})).error);
});
