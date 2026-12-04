import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {serializeDialogueState,nodeConversationId} from '../server/dialogue-state.js';

const execute=promisify(execFile),script=path.join(import.meta.dirname,'recover-dialogue-snapshot.mjs');
const messages=[{role:'user',content:'按人分类，不按群聊'}, {role:'assistant',content:'工作和生活分别建类'}, {role:'user',content:'这是需要找回的原文'}];
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'dialogue-snapshot-recovery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const state=serializeDialogueState({runs:[{id:'target',treeId:'method',nodeId:'PROOT',conversationId:nodeConversationId('method','PROOT'),status:'stopped',messages,output:'过时输出'},
    {id:'other',treeId:'people',nodeId:'ROOT',status:'completed',messages:[{role:'user',content:'其他节点不得改变'}]}],
    conversations:[{id:nodeConversationId('method','PROOT'),treeId:'method',nodeId:'PROOT',messages}]});
  const file=path.join(root,'.task-tree-direct-state.json');await writeFile(file,JSON.stringify(state));
  const git=args=>execute('git',args,{cwd:root});
  await git(['init','-q']);await git(['add','.']);
  await git(['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','history']);
  const commit=(await git(['rev-parse','HEAD'])).stdout.trim();
  state.runs[0].messages=[messages[0],{role:'user',content:'当前分叉，必须备份'}];
  state.conversations[0].messages=state.runs[0].messages;
  const original=JSON.stringify(state,null,2);await writeFile(file,original);
  const listener=createServer((req,res)=>res.end('{}'));
  await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  return {root,file,commit,original,port,state};
}
test('offline recovery restores exact original messages, backs up the current fork, and changes no other node',async t=>{
  const f=await fixture(t);
  const {stdout}=await execute(process.execPath,[script,f.root,f.commit,'method','PROOT',String(f.port),'--restore-snapshot']);
  const receipt=JSON.parse(stdout),after=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(receipt.before,2);assert.equal(receipt.after,3);
  assert.deepEqual(after.conversations[0].messages,messages);
  assert.deepEqual(after.runs[0].messages,messages);
  assert.equal(after.runs[0].status,'stopped');assert.equal(after.runs[0].output,'');
  assert.deepEqual(after.runs[1],f.state.runs[1]);
  assert.equal(await readFile(receipt.backup,'utf8'),f.original,'keep the original bytes, not a lossy normalized backup');
});
test('unavailable snapshot and an active server never overwrite current history',async t=>{
  const f=await fixture(t);
  await assert.rejects(execute(process.execPath,[script,f.root,'0000000','method','PROOT',String(f.port),'--restore-snapshot']));
  assert.equal(await readFile(f.file,'utf8'),f.original);
  const listener=createServer((req,res)=>res.end('{}'));
  await new Promise(resolve=>listener.listen(f.port,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>listener.close(resolve)));
  await assert.rejects(execute(process.execPath,[script,f.root,f.commit,'method','PROOT',String(f.port),'--restore-snapshot']),/服务仍在运行/);
  assert.equal(await readFile(f.file,'utf8'),f.original);
  assert.deepEqual(await readdir(f.root),['.git','.task-tree-direct-state.json']);
});
