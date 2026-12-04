import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {discoverPythonRuntime} from './runtime-environment-info.js';

test('runtime environment reuses the owner venv only after a real interpreter/module receipt',{skip:process.platform==='win32'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-python-info-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const cwd=path.join(root,'candidate'),owner=path.join(root,'owner'),venv=path.join(owner,'.venv');
 await mkdir(cwd);await mkdir(path.join(venv,'bin'),{recursive:true});await mkdir(path.join(venv,'lib'));
 await writeFile(path.join(venv,'pyvenv.cfg'),'home = /fixture/python\n');
 const executable=path.join(venv,'bin/python');
 const expected={executable,version:'3.fixture',prefix:venv,modules:{playwright:{available:true,origin:'/shared/playwright/__init__.py'},pytest:{available:false,origin:null}}};
 await writeFile(executable,`#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(expected))});`,{mode:0o755});
 const result=await discoverPythonRuntime({cwd,ownerProjectRoot:owner,environment:{PATH:''}});
 assert.equal(result.status,'available');assert.equal(result.selected.executable,executable);
 assert.equal(result.selected.source,'owner-venv');assert.deepEqual(result.selected.modules,expected.modules);
 assert.equal(result.selected.verified,true);assert.equal(result.selected.browserLaunchVerified,false,'installed Python module alone is not a passing browser test');
});

test('a directory name is not a Python contract and a failing interpreter is not reported available',{skip:process.platform==='win32'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-python-failed-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.venv','bin'),{recursive:true});await mkdir(path.join(root,'.venv','lib'));
 const executable=path.join(root,'.venv/bin/python');
 await writeFile(executable,`#!${process.execPath}\nprocess.exit(7);`,{mode:0o755});
 assert.equal((await discoverPythonRuntime({cwd:root,ownerProjectRoot:root,environment:{PATH:''}})).status,'unavailable');
 await writeFile(path.join(root,'.venv/pyvenv.cfg'),'home = /fixture\n');
 const result=await discoverPythonRuntime({cwd:root,ownerProjectRoot:root,environment:{PATH:''}});
 assert.equal(result.status,'unavailable');assert.equal(result.selected,null);
 assert.equal(result.candidates[0].exitCode,7);assert.equal(result.candidates[0].status,'failed');
});

test('cancelling an on-demand environment lookup reaps its probe and rejects the obsolete result',{skip:process.platform==='win32'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-python-abort-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const venv=path.join(root,'.venv');await mkdir(path.join(venv,'bin'),{recursive:true});await mkdir(path.join(venv,'lib'));
 await writeFile(path.join(venv,'pyvenv.cfg'),'home = /fixture\n');
 await writeFile(path.join(venv,'bin/python'),`#!${process.execPath}\nsetInterval(()=>{},1000);`,{mode:0o755});
 const controller=new AbortController();
 const pending=discoverPythonRuntime({cwd:root,environment:{PATH:''},signal:controller.signal});
 const observed=assert.rejects(pending,error=>error.name==='AbortError');
 await new Promise(resolve=>setTimeout(resolve,80));controller.abort();await observed;
});
