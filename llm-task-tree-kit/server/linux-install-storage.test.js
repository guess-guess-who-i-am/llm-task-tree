import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,writeFile,stat,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
const run=promisify(execFile),kit=path.resolve(import.meta.dirname,'..');

test('an unchanged installed project upgrades without allocating file contents',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'ide-install-storage-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const project=path.join(root,'project');await mkdir(project);
 const args=[path.join(kit,'scripts/install-linux-project.mjs'),project,kit];
 await run(process.execPath,args);
 const tracked=['AGENTS.md','llm-task-tree/task-tree.config.json','llm-task-tree/mcp-server.mjs','.cursor/mcp.json','.cursor/rules/llm-task-tree-edit.mdc'];
 const before=await Promise.all(tracked.map(async name=>[name,(await stat(path.join(project,name))).mtimeMs,await readFile(path.join(project,name),'utf8')]));
 const preload=path.join(root,'full-disk.mjs');
 await writeFile(preload,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
 fs.promises.writeFile=async()=>{throw Object.assign(new Error('simulated disk full'),{code:'ENOSPC'});};
 fs.promises.cp=async()=>{throw Object.assign(new Error('simulated disk full'),{code:'ENOSPC'});};
 syncBuiltinESMExports();`);
 await run(process.execPath,['--import',preload,...args]);
 for(const [name,mtime,content]of before){
  assert.equal((await stat(path.join(project,name))).mtimeMs,mtime,name+' must not be rewritten');
  assert.equal(await readFile(path.join(project,name),'utf8'),content);
 }
});

test('a failed rule update leaves the previous rule complete and no temporary file',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'ide-install-full-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const project=path.join(root,'project');await mkdir(project);
 const args=[path.join(kit,'scripts/install-linux-project.mjs'),project,kit];await run(process.execPath,args);
 const rule=path.join(project,'.cursor/rules/llm-task-tree-edit.mdc');
 const original='previous complete rule';await writeFile(rule,original);
 const preload=path.join(root,'partial-write.mjs');
 await writeFile(preload,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
 const write=fs.promises.writeFile,copy=fs.promises.cp;
 const full=()=>Object.assign(new Error('simulated disk full'),{code:'ENOSPC'});
 fs.promises.writeFile=async(file,bytes,...args)=>{if(String(file).includes('llm-task-tree-edit.mdc')){await write(file,'partial');throw full();}return write(file,bytes,...args);};
 fs.promises.cp=async(source,target,options)=>{if(String(target).endsWith('/rules')){await write(${JSON.stringify(rule)},'partial');throw full();}return copy(source,target,options);};
 syncBuiltinESMExports();`);
 await assert.rejects(run(process.execPath,['--import',preload,...args]),/simulated disk full/);
 assert.equal(await readFile(rule,'utf8'),original);
 assert.deepEqual((await readdir(path.dirname(rule))).filter(name=>name.endsWith('.tmp')),[]);
});
