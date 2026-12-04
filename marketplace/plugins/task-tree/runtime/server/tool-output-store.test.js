import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {projectCommandOutput,createToolReceiptProjection,createCommandOutputStore} from './tool-output-store.js';

test('duplicate receipts preserve the already sent prefix and reference the earliest exact result',()=>{
  const project=createToolReceiptProjection();
  const body=JSON.stringify({content:'必要事实🙂\n'.repeat(20000)+'唯一结尾验收条件'});
  const receipt=id=>({role:'tool',name:'read_file',tool_call_id:id,content:body});
  const first=receipt('r1');
  const initial=project([first]);
  const second=receipt('r2');
  const result=project([...initial.messages,second]);
  assert.equal(result.messages[0],first,'new duplicates must never rewrite an already sent full result');
  assert.equal(first.content,body);
  assert.ok(result.savedBytes>Buffer.byteLength(body)*0.99);
  assert.equal(JSON.parse(result.messages[1].content).identicalReceipt,'r1');
  const next=project([...result.messages,receipt('r3')]);
  assert.equal(next.messages[0],first);
  assert.equal(next.messages[1],result.messages[1],'existing references stay byte stable');
  assert.equal(JSON.parse(next.messages[2].content).identicalReceipt,'r1');
  assert.equal(next.messages.filter(m=>m.content===body).length,1);
  const compacted=project(next.messages.slice(1));
  assert.equal(compacted.messages[0].content,body,'a reference whose anchor was compacted must recover exact content');
  assert.equal(JSON.parse(compacted.messages[1].content).identicalReceipt,'r2');
});

test('different results, small receipts and a lone read remain exact; projections never invent content after compaction',()=>{
  const project=createToolReceiptProjection();
  const a={role:'tool',name:'read_file',tool_call_id:'a',content:'大文件'.repeat(10000)};
  const b={...a,tool_call_id:'b',content:a.content+'更改事实'};
  const small={...a,tool_call_id:'s',content:'ok'};
  assert.deepEqual(project([a,b,small,{...small,tool_call_id:'s2'}]).messages,[a,b,small,{...small,tool_call_id:'s2'}]);
  const duplicate=project([a,{...a,tool_call_id:'copy'}]);
  const summarized={...duplicate.messages[0],content:'【工具摘要】事实已汇总'};
  const restored=project([summarized,duplicate.messages[1]]);
  assert.equal(restored.messages[0],summarized);
  assert.equal(restored.messages[1].content,a.content);
});

async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'tool-output-test-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
test('small receipts and non-command data keep their exact inline representation',async t=>{
  const codexHome=await fixture(t);
  for(const original of [{ok:true,stdout:'完整短输出\n',stderr:''},{content:'不可外置的方法'.repeat(10000)},null]){
    assert.equal((await projectCommandOutput(original,{inlineTokenBudget:1000,codexHome})).content,JSON.stringify(original));
  }
  await assert.rejects(stat(path.join(codexHome,'task-tree-tool-output')),{code:'ENOENT'});
});
test('multi-megabyte failures preserve both streams, full receipt, Unicode tails and Hook metadata',async t=>{
  const codexHome=await fixture(t);
  const original={ok:false,exitCode:127,timedOut:false,stdout:'历史记录🙂\n'.repeat(180000)+'最后的必要事实',stderr:'错误：命令不存在\n',hookContext:'必须保留的方法',hookBlocked:true};
  const projected=await projectCommandOutput(original,{inlineTokenBudget:50000,codexHome});
  const view=JSON.parse(projected.content);
  assert.equal(view.exitCode,127);assert.equal(view.ok,false);assert.equal(view.hookBlocked,true);assert.equal(view.hookContext,original.hookContext);
  assert.equal(view.archivedOutput.complete,true);
  assert.equal(await readFile(view.archivedOutput.stdoutPath,'utf8'),original.stdout);
  assert.equal(await readFile(view.archivedOutput.stderrPath,'utf8'),original.stderr);
  const raw=await readFile(view.archivedOutput.receiptPath,'utf8');
  const {streams,...metadata}=JSON.parse(raw);
  const reconstructed={...metadata,...Object.fromEntries(await Promise.all(Object.entries(streams).map(async([key,file])=>[key,await readFile(file,'utf8')])))};
  assert.deepEqual(reconstructed,original);
  assert.equal(createHash('sha256').update(JSON.stringify(original)).digest('hex'),view.archivedOutput.sha256);
  assert.ok(Buffer.byteLength(raw)<1000,'metadata does not repeat either output stream');
  assert.ok(Buffer.byteLength(projected.content)<16000);
  if(process.platform!=='win32')assert.equal((await stat(view.archivedOutput.receiptPath)).mode&0o777,0o600);
});

test('one completed turn cleans only its own outputs and failed turns keep recoverable streams',async t=>{
  const codexHome=await fixture(t),a=createCommandOutputStore({codexHome}),b=createCommandOutputStore({codexHome});
  const result={ok:true,stdout:'完整内容'.repeat(10000),stderr:''};
  const first=await a.project(result,{inlineTokenBudget:100});
  const second=await b.project(result,{inlineTokenBudget:100});
  await a.close();await b.close({retain:true});
  await assert.rejects(stat(first.archive.stdoutPath),{code:'ENOENT'});
  assert.equal(await readFile(second.archive.stdoutPath,'utf8'),result.stdout);
});
test('parallel output archives never overwrite one another',async t=>{
  const codexHome=await fixture(t);
  const results=await Promise.all(Array.from({length:16},async(_,i)=>{
    const original={ok:true,stdout:('分支'+i+'\n').repeat(1000),stderr:''};
    const result=await projectCommandOutput(original,{inlineTokenBudget:100,codexHome});
    assert.equal(await readFile(result.archive.stdoutPath,'utf8'),original.stdout);
    return result.archive.receiptPath;
  }));
  assert.equal(new Set(results).size,16);
});
test('an archive storage failure retains the entire inline output instead of retrying a command or losing data',async t=>{
  const root=await fixture(t),codexHome=path.join(root,'not-a-directory');await writeFile(codexHome,'keep');
  const original={ok:true,stdout:'保留所有输出'.repeat(10000),stderr:''};
  const result=await projectCommandOutput(original,{inlineTokenBudget:100,codexHome});
  assert.equal(result.content,JSON.stringify(original));assert.equal(typeof result.error,'string');
});

test('a failure after creating an output directory removes the incomplete archive and keeps inline data',async t=>{
  const codexHome=await fixture(t),body='完整输出'.repeat(10000);let reads=0;
  const original={ok:false,get stdout(){if(++reads===3)throw new Error('simulated stream preparation failure');return body;},stderr:''};
  const result=await projectCommandOutput(original,{inlineTokenBudget:100,codexHome});
  assert.equal(JSON.parse(result.content).stdout,body);
  assert.match(result.error,/stream preparation failure/);
  const {readdir}=await import('node:fs/promises');
  assert.deepEqual(await readdir(path.join(codexHome,'task-tree-tool-output')),[]);
});

test('default output budget is independent of the 200K context threshold and previews the failure without another read',async t=>{
  const codexHome=await fixture(t);
  const original={ok:false,exitCode:1,stdout:'START-FACT\n'+'ordinary log 🙂\n'.repeat(3500)+'FINAL-FACT',stderr:'exact assertion mismatch\n'};
  const projected=await projectCommandOutput(original,{codexHome});
  const view=JSON.parse(projected.content);
  assert.ok(view.archivedOutput,'medium sized logs must not stay inline until 50K tokens');
  assert.match(view.outputPreview.stdout.head,/START-FACT/);
  assert.match(view.outputPreview.stdout.tail,/FINAL-FACT/);
  assert.equal(view.outputPreview.stderr.text,original.stderr);
  assert.ok(Buffer.byteLength(projected.content)<16000);
  assert.equal(await readFile(view.archivedOutput.stdoutPath,'utf8'),original.stdout);
  assert.equal(view.exitCode,1);
});

test('previews preserve Unicode and escaped text while omitted middle remains exactly recoverable',async t=>{
  const codexHome=await fixture(t);
  for(const token of ['🙂','中','\"\\\n']){
    const original={ok:false,exitCode:2,stdout:'',stderr:'BEGIN'+token.repeat(30000)+'END'};
    const projected=await projectCommandOutput(original,{codexHome});
    const view=JSON.parse(projected.content),preview=view.outputPreview.stderr;
    assert.equal(preview.omitted,true);
    assert.ok(original.stderr.startsWith(preview.head));
    assert.ok(original.stderr.endsWith(preview.tail));
    assert.equal(preview.head.includes('\uFFFD'),false);
    assert.equal(preview.tail.includes('\uFFFD'),false);
    assert.ok(Buffer.byteLength(projected.content)<16000);
    assert.equal(await readFile(view.archivedOutput.stderrPath,'utf8'),original.stderr);
  }
});
