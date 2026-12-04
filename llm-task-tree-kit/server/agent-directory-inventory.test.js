import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentDirectory} from './agent-directory.js';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'agent-inventory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const changedFiles=['docs/report.md','deleted.txt','资料/患者记录\n名字.txt',
  ...Array.from({length:3092},(_,i)=>`.venv-affect/lib/python3.9/site-packages/library/file-${i}.py`)];
 const report='实验已完成；中文验证仍缺失，不能宣称准确率达标。末尾事实ZX-17。';
 const instruction='核查真实实验，并交付实际结论。';
 const run={id:'original',status:'accepted',createdAt:'2026-11-12T00:00:00Z',updatedAt:'2026-11-12T01:00:00Z',
  jobs:[{taskId:'research',status:'completed',instruction,summary:instruction,output:report,changedFiles,
   deliverables:[{path:'docs/report.md'}]}]};
 const directory=createAgentDirectory({projectRoot:root,loadRun:async id=>{assert.equal(id,run.id);return run;}});
 directory.record(run);const agentId=(await directory.list())[0].agentId;
 return {root,run,directory,agentId,changedFiles,report};
}

test('latest model result preserves the full conclusion and retrieves an exact inventory without injecting thousands of paths',async t=>{
 const f=await fixture(t),before=structuredClone(f.run);
 const latest=await f.directory.tool('agent_read',{agentId:f.agentId,detail:'latest'});
 assert.equal(latest.report,f.report);
 assert.equal(latest.changedFiles,undefined,'model result must not inline the inventory');
 assert.equal(latest.summary,undefined,'duplicate instruction must not be repeated as a summary');
 assert.equal(latest.files.count,f.changedFiles.length);
 assert.ok(latest.files.locations.some(p=>p.path==='docs/report.md'));
 assert.ok(Buffer.byteLength(JSON.stringify(latest))<8000);
 const inventory=JSON.parse(await readFile(latest.fileInventory.path,'utf8'));
 assert.deepEqual(inventory.changedFiles,f.changedFiles,'deleted, Unicode, newline and environment paths remain available');
 assert.equal(latest.fileInventory.files,f.changedFiles.length);
 assert.deepEqual(f.run,before);
 const raw=await f.directory.read(f.agentId);
 assert.deepEqual(raw.turns[0].changedFiles,f.changedFiles,'human history/API retains original records');
});

test('history model result projects every turn while keeping reports and distinct task summaries',async t=>{
 const f=await fixture(t);f.run.jobs[0].summary='单独的科学限制，不能省略。';f.directory.record(f.run);
 const history=await f.directory.tool('agent_read',{agentId:f.agentId,detail:'history'});
 assert.equal(history.turns[0].report,f.report);
 assert.equal(history.turns[0].changedFiles,undefined);
 assert.equal(history.turns[0].summary,f.run.jobs[0].summary);
 assert.deepEqual(JSON.parse(await readFile(history.turns[0].fileInventory.path,'utf8')).changedFiles,f.changedFiles);
 assert.ok(Buffer.byteLength(JSON.stringify(history))<10000);
});

test('concurrent readers reuse immutable inventory and changed versions never overwrite old evidence',async t=>{
 const f=await fixture(t);
 const read=()=>f.directory.tool('agent_read',{agentId:f.agentId,detail:'latest'});
 const [a,b]=await Promise.all([read(),read()]);assert.equal(a.fileInventory.path,b.fileInventory.path);
 f.run.jobs[0].changedFiles=['new.txt'];
 const c=await read();assert.notEqual(c.fileInventory.path,a.fileInventory.path);
 assert.deepEqual(JSON.parse(await readFile(a.fileInventory.path,'utf8')).changedFiles,f.changedFiles);
 assert.deepEqual(JSON.parse(await readFile(c.fileInventory.path,'utf8')).changedFiles,['new.txt']);
});

test('empty inventory and failed worker keep truthful status, error and the complete failure report',async t=>{
 const f=await fixture(t);Object.assign(f.run.jobs[0],{status:'failed',error:'source unavailable',changedFiles:[],output:'失败，已有报告保留。'});f.directory.record(f.run);
 const value=await f.directory.tool('agent_read',{agentId:f.agentId,detail:'latest'});
 assert.equal(value.status,'failed');assert.equal(value.error,'source unavailable');assert.equal(value.report,'失败，已有报告保留。');
 assert.deepEqual(value.files,{count:0,locations:[]});assert.equal(value.fileInventory,undefined);
});
