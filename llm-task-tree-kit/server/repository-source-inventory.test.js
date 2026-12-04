import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRepositorySourceInventory,sourceInventoryPrompt} from './repository-source-inventory.js';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager} from './parallel-worktree.js';
test('repository inventory distinguishes a README-only frontend from original backend source without reading bodies',()=>{
 const rows=buildRepositorySourceInventory(['ctms_vue-main/README.md','h6dp-main/ctms-java/pom.xml','h6dp-main/ctms-java/src/Main.java','node_modules/copied/index.js','备用/IDE分支/工作区/old/index.js']);
 assert.equal(rows.find(row=>row.path==='ctms_vue-main').readmeOnly,true);
 assert.deepEqual(rows.find(row=>row.path==='h6dp-main').entrypoints,['h6dp-main/ctms-java/pom.xml']);
 assert.equal(rows.find(row=>row.path==='h6dp-main').sourceFiles,1);
 assert.equal(rows.length,2);
 const text=sourceInventoryPrompt(rows,{inputPaths:['h6dp-main']});
 assert.match(text,/Main.java/);assert.match(text,/先读已有实现/);
 assert.doesNotMatch(text,/ctms_vue-main/);
});
test('source discovery includes existing untracked implementations before a planner creates replacements',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'prior-source-inventory-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'README.md'),'existing project');
 const workspace=createGitWorkspaceManager({projectRoot:root});await workspace.prepare('sources');
 await mkdir(path.join(root,'prior-ui'));await writeFile(path.join(root,'prior-ui/app.js'),'export const existing = true;');
 const inventory=await workspace.sourceInventory(root);
 assert.equal(inventory.find(row=>row.path==='prior-ui')?.sourceFiles,1);
});

test('a root README cannot mask an unmatched existing implementation',()=>{
 const rows=buildRepositorySourceInventory(['README.md','backend/src/Main.java','frontend/README.md','archives/setup.exe']);
 const prompt=sourceInventoryPrompt(rows,{writeSet:['new-ui/app.js']});
 assert.match(prompt,/backend\/src\/Main.java/);
 assert.match(prompt,/archives/,'archive-only input must remain distinguishable from missing source');
});
test('all explicitly requested modules survive alphabetical truncation and dot-relative paths',()=>{
 const paths=Array.from({length:16},(_,i)=>`module-${String(i).padStart(2,'0')}/app.js`);
 const rows=buildRepositorySourceInventory(['README.md',...paths]);
 const prompt=sourceInventoryPrompt(rows,{inputPaths:paths.map(file=>'./'+file)});
 for(const file of paths)assert.ok(prompt.includes(file),`missing requested ${file}`);
});
test('committed source baseline is immutable while the working inventory changes',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'source-baseline-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'prior-ui'));await writeFile(path.join(root,'prior-ui/README.md'),'source not supplied');
 const workspace=createGitWorkspaceManager({projectRoot:root});const state=await workspace.prepare('baseline');
 await writeFile(path.join(state.integrationPath,'prior-ui/app.js'),'newly implemented');
 const baseline=await workspace.sourceInventory(state.integrationPath,{ref:state.snapshotCommit});
 const current=await workspace.sourceInventory(state.integrationPath);
 assert.equal(baseline.find(row=>row.path==='prior-ui').sourceFiles,0);
 assert.equal(current.find(row=>row.path==='prior-ui').sourceFiles,1);
 await workspace.cleanup(state);
});

test('root-file jobs still discover the existing module, and broad maps disclose omissions',()=>{
 const rows=buildRepositorySourceInventory(['README.md',...Array.from({length:16},(_,i)=>`m${String(i).padStart(2,'0')}/main.java`)]);
 const prompt=sourceInventoryPrompt(rows,{writeSet:['index.html']});
 assert.match(prompt,/main.java/);assert.match(prompt,/另有 5 个目录未展开/);
 const explicit=sourceInventoryPrompt(rows,{inputPaths:['m15']});
 assert.match(explicit,/m15\/main.java/);assert.doesNotMatch(explicit,/m00\/main.java/);
});
