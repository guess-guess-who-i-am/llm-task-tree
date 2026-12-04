import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pythonEnvironmentRoots,outsidePythonEnvironments} from './python-environments.js';

test('large inventory yields to cancellation before enumerating all paths',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'python-inventory-cancel-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const controller=new AbortController(),reason=Error('cancel inventory');let consumed=0;
 function* files(){for(let i=0;i<100000;i++){consumed++;yield `source/pkg${i}/nested/file.py`;}}
 const timer=setTimeout(()=>controller.abort(reason),0);t.after(()=>clearTimeout(timer));
 await assert.rejects(pythonEnvironmentRoots(root,files(),{signal:controller.signal}),error=>error===reason);
 assert.ok(consumed<=2048,`consumed ${consumed} paths before cancellation`);
});

test('changed package files identify structural environments without hiding similar business directories',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'python-inventory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 for(const name of ['runtime/custom','.venv-study']){
  await mkdir(path.join(root,name,'bin'),{recursive:true});
  await mkdir(path.join(root,name,'lib'),{recursive:true});
  await writeFile(path.join(root,name,'pyvenv.cfg'),'home = /installed/python\n');
 }
 await writeFile(path.join(root,'runtime/custom/bin/python'),'fixture interpreter');
 const files=['runtime/custom/lib/pkg/a.py','.venv-study/lib/actual.py','src/.venv-study.py','runtime/custom/lib/pkg/b.py'];
 const roots=await pythonEnvironmentRoots(root,files);
 assert.deepEqual(roots,['runtime/custom']);
 assert.deepEqual(outsidePythonEnvironments(files,roots),['.venv-study/lib/actual.py','src/.venv-study.py']);
});
