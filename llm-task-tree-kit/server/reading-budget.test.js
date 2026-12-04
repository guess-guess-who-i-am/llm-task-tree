import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {buildReadingContext} from './reading-context.js';
import {createReadingLibrary,completeWithReading} from './reading-library.js';
import {estimateContextTokens} from './deepseek-context.js';

test('wide articles start compact while distant definitions remain searchable',async()=>{
 const sources=Array.from({length:100},(_,i)=>({key:'tree.md#'+i,nodeId:i?'N'+i:'ROOT',title:'概念'+i,fields:{Notes:'背景'.repeat(1000)+(i===99?'异地精确定义':'')},relations:[],references:[]}));
 const chapters=Array.from({length:12},(_,i)=>({id:'c'+i,title:'章节'+i,markdown:'论述'.repeat(6000),dependsOn:[],sourceRefs:[]}));
 const library=createReadingLibrary({projectRoot:os.tmpdir(),sources,chapters});
 const p=await buildReadingContext({projectRoot:os.tmpdir(),tree:{id:'method'},sources,chapters,library,targetIds:['c5'],preferredKeys:['tree.md#5']});
 assert.ok(JSON.stringify(p).length<=24000,'first load must no longer fill 60k characters');
 assert.ok(p.chapters.some(c=>c.id==='c5'&&c.markdown.length>=1000),'keep the current section useful');
 assert.ok(p.chapters.every(c=>!c.partial||c.readKey));
 const found=await library.execute({tool:'reading_search',query:'异地精确定义'});
 assert.ok(found.hits.some(h=>h.key==='node:tree.md#99'));
});

test('reading rounds have a bounded working set and evicted pages can be restored',async()=>{
 const sources=Array.from({length:16},(_,i)=>({key:'tree.md#'+i,title:'证据'+i,fields:{Notes:'原文'+i+'x'.repeat(5000)},references:[]}));
 const library=createReadingLibrary({projectRoot:os.tmpdir(),sources,chapters:[]});
 const base=[{role:'system',content:'六部分讲解，保留引用'},{role:'user',content:'只改所选描述，不修改其它章节'}];
 let calls=0,executions=0;const sizes=[];
 const answer=await completeWithReading({messages:base,library:{execute:async r=>{executions++;return library.execute(r);}},complete:async messages=>{
  assert.equal(messages[1].content,base[1].content);
  sizes.push(estimateContextTokens(messages));
  if(calls===16){assert.ok(!messages.some(m=>m.content.includes('原文0'+'x'.repeat(100))),'old bodies must leave the active request');assert.match(JSON.stringify(messages),/node:tree.md#0/,'keep a retrievable location');}
  if(calls===17){assert.match(messages.at(-1).content,/原文0/,'a cached but evicted read must return its original body');assert.match(JSON.stringify(messages),/已核实：原文0/,'carry sourced notes without another summary call');return {text:'完成'};}
  const index=calls===16?0:calls;calls++;
  return {text:JSON.stringify({tool:'reading_read',key:'node:tree.md#'+index,limit:8192,notes:'已核实：原文0，出处 node:tree.md#0 @0；只是派生笔记'})};
 }});
 assert.equal(answer.text,'完成');assert.equal(executions,16,'restoring a page should reuse the in-memory result');
 assert.ok(Math.max(...sizes)<18000,'history must not grow linearly with 16 original pages');
 assert.deepEqual(base,[{role:'system',content:'六部分讲解，保留引用'},{role:'user',content:'只改所选描述，不修改其它章节'}]);
});

test('repeated active reads retain exactly one original and newer sourced notes',async()=>{
 let round=0,executions=0;
 await completeWithReading({messages:[{role:'system',content:'框架'},{role:'user',content:'问题'}],library:{execute:async()=>{executions++;return {key:'node:a',offset:0,content:'唯一原文标记'};}},complete:async messages=>{
  if(round===2){assert.equal(messages.filter(m=>m.content.includes('唯一原文标记')).length,1);assert.match(JSON.stringify(messages),/新结论/);return {text:'完成'};}
  return {text:JSON.stringify({tool:'reading_read',key:'node:a',notes:++round===1?'旧结论':'新结论'})};
 }});assert.equal(executions,1);
});

test('reading-budget exhaustion preserves answer task without requesting a defensive file inventory',async()=>{
 let calls=0,reads=0;
 const result=await completeWithReading({messages:[{role:'system',content:'讲清设计方法'},{role:'user',content:'只更新方法章节'}],
  library:{execute:async()=>{reads++;return {key:'node:a',offset:0,content:'直接插入，唯一约束阻止重复'};}},
  complete:async messages=>{
   calls++;
   if(calls===26){
    assert.equal(messages[1].content,'只更新方法章节');
    assert.match(messages.at(-1).content,/只简短指出会影响结论的关键未知/);
    assert.match(messages.at(-1).content,/不罗列未读文件或汇报读取过程/);
    assert.match(messages.at(-1).content,/不能谎称已读完/);
    return {text:'数据库在写入时用唯一约束拒绝重复预约。'};
   }
   return {text:JSON.stringify({tool:'reading_read',key:'node:a',offset:0,limit:100})};
  }});
 assert.equal(reads,1);assert.equal(calls,26);assert.match(result.text,/唯一约束/);
});
