import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentRuntime} from './agent-runtime.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';

test('read_file discovers real directory entries from an isolated worker without guessing filenames',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'runtime-directory-read-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=path.join(root,'worker'),knowledge=path.join(root,'source','knowledge');
  await mkdir(cwd);await mkdir(path.join(knowledge,'子目录'),{recursive:true});
  await writeFile(path.join(knowledge,'guina .txt'),'真实材料');
  await writeFile(path.join(knowledge,'s41586.pdf'),'%PDF-test');
  const runtime=await createAgentRuntime({cwd,homeDir:root,codexHome:path.join(root,'.codex'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(()=>runtime.close());
  const result=await runtime.call('read_file',{path:knowledge});
  assert.equal(result.type,'directory');
  assert.equal(result.path,knowledge);
  assert.deepEqual(result.entries.map(e=>e.name),['guina .txt','s41586.pdf','子目录']);
  assert.equal(result.entries.find(e=>e.name==='子目录').type,'directory');
  assert.equal(result.entries.find(e=>e.name==='s41586.pdf').readTool,'read_document');
  assert.match(result.content,/目录/);
  assert.equal((await runtime.call('read_file',{path:result.entries[0].path})).content,'真实材料');
  const relative=await runtime.call('read_file',{path:path.relative(cwd,knowledge)});
  assert.deepEqual(relative.entries,result.entries);
  const empty=await runtime.call('read_file',{path:path.join(knowledge,'子目录')});
  assert.deepEqual(empty.entries,[]);
  await assert.rejects(runtime.call('read_file',{path:path.join(knowledge,'README.md')}),{code:'ENOENT'});
  await writeFile(path.join(knowledge,'.env'),'test-secret');
  await assert.rejects(runtime.call('read_file',{path:path.join(knowledge,'.env')}),/Credential/);
});

test('shared worker RPC preserves the directory listing and exact follow-up file read',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'directory-rpc-'));
  let runtime;
  t.after(async()=>{await runtime?.close();await rm(root,{recursive:true,force:true});});
  await mkdir(path.join(root,'knowledge'));
  await writeFile(path.join(root,'knowledge','真实文件.txt'),'目录发现后的完整内容');
  runtime=await createSharedAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),socketPath:path.join(root,'worker.sock')});
  const listing=await runtime.call('read_file',{path:'knowledge'});
  assert.equal(listing.type,'directory');
  assert.equal(listing.entries.length,1);
  assert.equal((await runtime.call(listing.entries[0].readTool,{path:listing.entries[0].path})).content,'目录发现后的完整内容');
});
