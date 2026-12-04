import test from 'node:test';import assert from'node:assert/strict';
import{mkdtemp,readFile,writeFile,rm,stat,mkdir,realpath}from'node:fs/promises';import path from'node:path';import os from'node:os';
import * as output from'./tool-output-store.js';import{textWindow,TEXT_WINDOW_BYTES}from'./text-window.js';
import{assertCompletionReviewReadPath}from'./completion-review-readonly.js';
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'web-projection-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
const page=()=>({url:'https://example.org/paper',finalUrl:'https://example.org/paper',status:200,title:'论文',content:'原始空格  保留🙂\n'.repeat(12000)+'关键尾部结论\n',links:Array.from({length:1000},(_,i)=>({url:'https://example.org/ref/'+i,text:'原始引用 '+i})),truncated:false,bytes:900000});
test('large web observations preserve exact text, links and complete receipt outside model input',async t=>{
 const root=await fixture(t),original=page(),serialized=JSON.stringify(original);
 const result=await output.projectWebPageOutput(original,{codexHome:root});const view=JSON.parse(result.content);
 assert.ok(result.archive);assert.equal(JSON.stringify(original),serialized);
 assert.equal(await readFile(view.source.textPath,'utf8'),original.content);
 assert.deepEqual(JSON.parse(await readFile(view.source.linksPath,'utf8')),original.links);
 assert.deepEqual(JSON.parse(await readFile(view.source.receiptPath,'utf8')),original);
 assert.equal(view.source.complete,true);assert.equal(view.source.linkCount,1000);
 assert.ok(Buffer.byteLength(view.content)<=TEXT_WINDOW_BYTES);assert.equal(view.truncated,true);
 let recovered=view.content,next=view.nextRead;while(next){const chunk=textWindow(await readFile(next.path,'utf8'),next);recovered+=chunk.content;next=chunk.nextRead;}
 assert.equal(recovered,original.content);assert.ok(Buffer.byteLength(result.content)<Buffer.byteLength(serialized)/4);
});
test('small web receipts, errors and unrelated large content remain unchanged',async t=>{
 const root=await fixture(t);for(const original of [{...page(),content:'短正文',links:[]},{ok:false,error:'HTTP 403'},{content:'规则'.repeat(20000)}]){
  const result=await output.projectWebPageOutput(original,{codexHome:root});assert.equal(result.content,JSON.stringify(original));assert.equal(result.archive,undefined);
 }
});
test('archive failure retains complete original page and reports failure rather than losing content',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'task-tree-tool-output'),'not a directory');
 const original=page(),result=await output.projectWebPageOutput(original,{codexHome:root});
 assert.equal(result.content,JSON.stringify(original));assert.ok(result.error);
});
test('web archives follow turn retention and cleanup and grant only exact host-owned read paths',async t=>{
 const root=await fixture(t),candidate=path.join(root,'candidate');await mkdir(candidate);
 const store=output.createCommandOutputStore({codexHome:root});const result=await store.projectWebPage(page());
 const paths=await Promise.all(['receiptPath','textPath','linksPath'].map(k=>realpath(result.archive[k])));
 for(const file of paths)await assertCompletionReviewReadPath(candidate,file,{receiptPaths:paths});
 const untrusted=path.join(path.dirname(paths[0]),'untrusted.txt');await writeFile(untrusted,'not a host receipt');
 await assert.rejects(assertCompletionReviewReadPath(candidate,untrusted,{receiptPaths:[...paths,untrusted]}),{code:'REVIEW_READ_OUT_OF_SCOPE'});
 await store.close({retain:true});await stat(paths[0]);await store.close();await assert.rejects(stat(paths[0]),{code:'ENOENT'});
});

test('identical parallel page receipts share one exact projection while changed content is never reused',async t=>{
 const root=await fixture(t),store=output.createCommandOutputStore({codexHome:root}),original=page();
 const results=await Promise.all([store.projectWebPage(original),store.projectWebPage(structuredClone(original))]);
 assert.equal(results[0].content,results[1].content,'changing archive paths must not defeat exact receipt deduplication');
 const changed=await store.projectWebPage({...original,content:original.content+'新增结论'});
 assert.notEqual(changed.archive.receiptPath,results[0].archive.receiptPath);
 assert.equal(await readFile(changed.archive.textPath,'utf8'),original.content+'新增结论');
 const project=output.createToolReceiptProjection();
 const view=project(results.map((r,i)=>({role:'tool',name:'fetch_url',tool_call_id:'p'+i,content:r.content})));
 assert.equal(JSON.parse(view.messages[1].content).identicalReceipt,'p0');
 await store.close();await assert.rejects(stat(results[0].archive.receiptPath),{code:'ENOENT'});
});
