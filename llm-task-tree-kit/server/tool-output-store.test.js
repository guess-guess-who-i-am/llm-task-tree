import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {projectCommandOutput,createToolReceiptProjection,createCommandOutputStore} from './tool-output-store.js';
import {textWindow} from './text-window.js';

test('contained source windows reference exact earlier bytes while preserving metadata and restoring missing anchors',()=>{
  const project=createToolReceiptProjection();
  const source=Array.from({length:1000},(_,i)=>`${i}: source fact 🙂 ${'x'.repeat(40)}`).join('\n');
  const make=(id,offset,limit,text=source,file='/project/main.js')=>({role:'tool',name:'read_file',tool_call_id:id,
    content:JSON.stringify({...textWindow(text,{path:file,offset,limit}),hookContext:'retain exact hook',hookBlocked:false})});
  const full=make('full',1,450),subset=make('subset',100,300);
  const first=project([full,subset]);
  assert.equal(first.messages[0],full);
  const view=JSON.parse(first.messages[1].content),original=JSON.parse(subset.content);
  assert.equal(view.contentReference.toolCallId,'full');assert.equal(view.content,undefined);
  assert.equal(view.hookContext,original.hookContext);assert.equal(view.hookBlocked,false);
  assert.deepEqual(view.nextRead,original.nextRead);assert.equal(view.offset,100);
  const anchor=JSON.parse(full.content).content;
  assert.equal(anchor.slice(view.contentReference.startUtf16,view.contentReference.endUtf16),original.content);
  assert.ok(first.savedBytes>16000);
  const again=project(first.messages);assert.equal(again.messages[1],first.messages[1],'sent references retain their exact cached prefix');
  const compacted=project(first.messages.slice(1));assert.equal(compacted.messages[0],subset,'source removed by compaction restores the original observation');
  const changed=make('changed',100,300,source.replace('100: source fact','100: CHANGED fact'));
  const other=make('other',100,300,source,'/project/other.js');
  assert.deepEqual(project([full,changed,other]).messages,[full,changed,other],'different paths or changed source are never treated as cached facts');
});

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

test('repeated skill text reuses an in-context receipt even with a fresh hook; changed and missing evidence stays inline',()=>{
  const project=createToolReceiptProjection();
  const skill='方法与实操约束🙂\n'.repeat(250);
  const receipt=(id,content=skill,path='/project/skills/gate/SKILL.md',metadata={})=>({role:'tool',name:'skills_read',tool_call_id:id,
    content:JSON.stringify({path,content,hookContext:`本次 Hook ${id}`,hookBlocked:false,...metadata})});
  const first=receipt('first'),second=receipt('second',skill,undefined,{description:'updated metadata'});
  const changed=receipt('changed',skill+'新增验收步骤'),other=receipt('other',skill,'/project/skills/other/SKILL.md');
  const blocked=receipt('blocked',skill,undefined,{hookBlocked:true});
  const sent=project([first,second,changed,other,blocked]);
  assert.equal(sent.messages[0],first);
  const {contentReference,...view}=JSON.parse(sent.messages[1].content);
  assert.equal(contentReference?.toolCallId,'first');
  assert.equal(contentReference.sha256,createHash('sha256').update(skill).digest('hex'));
  assert.deepEqual({...view,content:skill},JSON.parse(second.content));
  assert.deepEqual(sent.messages.slice(2),[changed,other,blocked]);
  assert.ok(sent.savedBytes>Buffer.byteLength(skill)*0.9);
  assert.equal(project(sent.messages).messages[1],sent.messages[1]);
  assert.equal(project(sent.messages.slice(1)).messages[0],second);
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

test('small successful source windows reuse exact evidence without hiding changes or missing anchors',()=>{
 const project=createToolReceiptProjection();
 const source='necessary fact\n'.repeat(150);
 const make=(id,body=source)=>({role:'tool',name:'read_file',tool_call_id:id,
  content:JSON.stringify({...textWindow(body,{path:'/project/small.js',limit:150}),hookContext:'Hook '+id,hookBlocked:false})});
 const a=make('small-a'),b=make('small-b');
 assert.ok(Buffer.byteLength(b.content)<16384);
 const sent=project([a,b]);
 const value=JSON.parse(sent.messages[1].content);
 assert.equal(value.content,undefined);
 assert.equal(value.contentReference.toolCallId,'small-a');
 assert.equal(value.hookContext,'Hook small-b');
 assert.ok(sent.savedBytes>1000);
 assert.equal(project(sent.messages).messages[1],sent.messages[1]);
 assert.equal(project(sent.messages.slice(1)).messages[0],b);
 const changed=make('changed','changed fact\n'.repeat(150));
 assert.deepEqual(project([a,changed]).messages,[a,changed]);
});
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


test('batch file observations reuse earlier full sources and recover after compaction',()=>{
 const project=createToolReceiptProjection();
 const source=Array.from({length:600},(_,i)=>`${i}: protocol fact ${'x'.repeat(70)}`).join('\n');
 const make=(id,text=source)=>({role:'tool',name:'read_files',tool_call_id:id,content:JSON.stringify({ok:true,mode:'ordered',
  results:[{path:'/project/AGENTS.md',toolCallId:id+'-0',ok:true,result:{...textWindow(text,{path:'/project/AGENTS.md',offset:1,limit:600}),hookContext:'Hook '+id,hookBlocked:false}}]})});
 const first=make('batch-a'),second=make('batch-b');
 const sent=project([first,second]);
 assert.equal(sent.savedBytes,Buffer.byteLength(first.content)+Buffer.byteLength(second.content)
  -sent.messages.reduce((total,message)=>total+Buffer.byteLength(message.content),0),'reported savings equal actual top-level context bytes removed');
 const body=JSON.parse(sent.messages[1].content).results[0].result;
 assert.equal(body.content,undefined);
 assert.equal(body.contentReference.toolCallId,'batch-a-0');
 assert.equal(body.contentReference.batchToolCallId,'batch-a');
 assert.equal(body.contentReference.resultIndex,0);
 assert.equal(body.hookContext,'Hook batch-b');
 assert.ok(sent.savedBytes>30000);
 assert.equal(project(sent.messages).messages[1],sent.messages[1],'projected batch remains a stable sent prefix');
 assert.equal(project(sent.messages.slice(1)).messages[0],second,'compacted batch anchors recover original full bytes');
 assert.equal(project([first,make('changed',source.replace('0: protocol fact','0: changed fact!'))]).duplicateReceipts,0);
 assert.equal(project([first,make('unseen-change',source+'changed')]).duplicateReceipts,1,'changes outside the returned window do not change this observation');
});

test('batch projection preserves failures, changed windows and per-child metadata',()=>{
 const project=createToolReceiptProjection();
 const source='existing source\n'.repeat(2000);
 const read=(id,path='/project/a.js',extra={})=>({path,toolCallId:id,ok:true,result:{...textWindow(source,{path,limit:2000}),...extra}});
 const batch=(id,results)=>({role:'tool',name:'read_files',tool_call_id:id,content:JSON.stringify({ok:results.every(r=>r.ok),mode:'parallel',results,hookContext:'outer '+id})});
 const first=batch('a',[read('a-0')]);
 const items=[read('b-0'),read('b-1','/project/other.js'),{path:'missing',toolCallId:'b-2',ok:false,result:{ok:false,error:'ENOENT'}},
  read('b-3','/project/a.js',{hookBlocked:true}),{path:'/project/a.js',toolCallId:'b-4',ok:true,reusedFrom:0}];
 const second=batch('b',items);const sent=project([first,second]);const value=JSON.parse(sent.messages[1].content);
 assert.equal(value.results[0].result.content,undefined);
 assert.equal(value.hookContext,'outer b');
 assert.deepEqual(value.results.slice(1),items.slice(1));
});

test('direct reads and batch reads share exact source identity in either direction',()=>{
 for(const batchFirst of [true,false]){
  const project=createToolReceiptProjection();
  const result=textWindow('source detail\n'.repeat(2400),{path:'/project/main.js',limit:2400});
  const direct={role:'tool',name:'read_file',tool_call_id:'single',content:JSON.stringify(result)};
  const batch={role:'tool',name:'read_files',tool_call_id:'batch',content:JSON.stringify({ok:true,mode:'parallel',results:[{path:result.path,ok:true,toolCallId:'child',result}]})};
  const sent=project(batchFirst?[batch,direct]:[direct,batch]);
  const value=JSON.parse(sent.messages[1].content);const view=batchFirst?value:value.results[0].result;
  assert.ok(view.contentReference||view.identicalReceipt);
  assert.equal(view.content,undefined);
  assert.equal(project(sent.messages.slice(1)).messages[0],batchFirst?direct:batch);
 }
});

test('unchanged completed command streams reuse exact output across round trips while fresh status stays inline',()=>{
  const project=createToolReceiptProjection();
  const output='verification evidence: full result ✓\n'.repeat(110);
  const receipt=(id,extra={})=>({role:'tool',name:'exec_command',tool_call_id:id,content:JSON.stringify({
    ok:true,exitCode:0,stdout:output,stderr:'',durationMs:Number(id.split('-').at(-1)),hookContext:id,...extra
  })});
  const initial=receipt('first-1'),second=receipt('second-2');
  const projected=project([initial,second]);
  const view=JSON.parse(projected.messages[1].content);
  assert.equal(projected.messages[0],initial);
  assert.equal(view.outputReference?.toolCallId,'first-1','duplicate streams should not be retransmitted with new timing');
  assert.equal(view.stdout,undefined);
  assert.equal(view.durationMs,2);
  assert.equal(view.exitCode,0);
  assert.equal(view.hookContext,'second-2');
  assert.ok(projected.savedBytes>3500);
  assert.equal(project(projected.messages).messages[1],projected.messages[1]);
  assert.equal(project(projected.messages.slice(1)).messages[0],second);
  const changed=receipt('changed-3',{stderr:'new evidence'});
  const running=receipt('running-4',{running:true});
  const failed=receipt('failed-5',{ok:false,exitCode:1});
  const batched={role:'tool',name:'exec_commands',tool_call_id:'batch',content:JSON.stringify({ok:false,results:[
    {id:'repeat',toolCallId:'child',...JSON.parse(second.content)},
    {id:'failure',toolCallId:'child-failure',...JSON.parse(failed.content)}
  ]})};
  const nested=project([initial,changed,running,failed,batched]);
  assert.deepEqual(nested.messages.slice(0,4),[initial,changed,running,failed]);
  const children=JSON.parse(nested.messages[4].content).results;
  assert.equal(children[0].outputReference.toolCallId,'first-1');
  assert.equal(children[0].id,'repeat');
  assert.equal(children[1].stdout,output);
  assert.equal(project(nested.messages.slice(1)).messages[3],batched,'lost anchor restores batched bytes');
});

test('unchanged long Hook guidance is sent once, while distinct observations and refusals remain visible',()=>{
  const hookContext='相同的宿主提示：按目标取证，保留所有结果。\n'.repeat(220);
  const make=(id,fields)=>({role:'tool',name:'exec_command',tool_call_id:id,content:JSON.stringify({
    stdout:'观察 '+id,exitCode:0,hookBlocked:false,hookContext,...fields
  })});
  const first=make('a'), second=make('b'), refused=make('c',{hookBlocked:true}), changed=make('d',{hookContext:hookContext+'新约束'});
  const project=createToolReceiptProjection();
  const input=[first,second,refused,changed];
  const result=project(input);
  assert.equal(result.messages[0],first);
  const {hookContextReference,...observation}=JSON.parse(result.messages[1].content);
  assert.equal(hookContextReference?.toolCallId,'a');
  assert.deepEqual({...observation,hookContext},JSON.parse(second.content));
  assert.deepEqual(result.messages.slice(2),[refused,changed]);
  assert.ok(result.savedBytes>Buffer.byteLength(hookContext)*0.9);
  assert.equal(project(result.messages).messages[1],result.messages[1]);
  assert.equal(project(result.messages.slice(1)).messages[0],second);
});
