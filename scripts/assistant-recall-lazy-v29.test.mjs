import test from 'node:test';
import assert from 'node:assert/strict';
import {lazyCatalog,resolveSelection} from './assistant-recall-lazy-v29.mjs';
test('源选择不把所有中文单字命中展开；完整原文及邻接更正仍可读',()=>{
 const archive=[{role:'user',content:'选项？'},{role:'assistant',content:'第二种：保留双空格  Ω；函数f(x)。'},{role:'user',content:'采用第二种'},{role:'assistant',content:'另一个分支继续'},{role:'user',content:'改成9秒'}];
 const memory={events:archive.map((m,i)=>({text:m.content,sourceIds:['m'+i]}))},catalog=lazyCatalog(memory,archive);
 const out=resolveSelection(catalog,archive,{sourceIds:['m1','m1']});
 assert.deepEqual(out.sources.map(x=>x.id),['m0','m1','m2']);
 assert.equal(out.sources[1].content,archive[1].content);assert.ok(out.laterUserSources.includes('m4'));
 assert.equal(out.sourceIds.length,1);assert.throws(()=>resolveSelection(catalog,archive,{sourceIds:['m55']}),/UNKNOWN/);
 assert.equal(archive.length,5);
});
test('完整无摘要来源索引可回查旧助手，不带隐藏评测器',()=>{
 const archive=[{role:'user',content:'开始'},{role:'assistant',content:'旧说明'.repeat(5000)}];
 const c=lazyCatalog(null,archive);assert.equal(c[1].record.content,archive[1].content);
 assert.equal(resolveSelection(c,archive,{sourceIds:['m1']}).sources[1].content,archive[1].content);
});
