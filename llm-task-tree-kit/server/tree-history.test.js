import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,symlink,readdir,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {recordTreeHistory,observeTreeHistory,listTreeHistory,readTreeHistory} from './tree-history.js';
test('same-second concurrent saves deduplicate by content without overwriting distinct states',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'history-store-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const values=['甲','乙','丙','甲','乙'];await Promise.all(values.map(v=>recordTreeHistory(dir,v,'中文'.repeat(100))));
 const entries=await listTreeHistory(dir);assert.equal(entries.length,3);
 assert.deepEqual(new Set(await Promise.all(entries.map(e=>readTreeHistory(dir,e.name)))),new Set(values));
 await observeTreeHistory(dir,'新值');await observeTreeHistory(dir,'新值');
 const before=await readdir(dir);await observeTreeHistory(dir,'更新值');
 assert.equal((await readdir(dir)).length,before.length+1);
 assert.equal(await readTreeHistory(dir,'../task-tree.md'),null);
 await symlink(path.join(dir,entries[0].name),path.join(dir,'link.md'));assert.equal(await readTreeHistory(dir,'link.md'),null);
 assert.equal((await listTreeHistory(dir)).length,5);
});
test('independent histories and old-format files stay isolated and readable',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'history-isolation-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const a=path.join(root,'a'),b=path.join(root,'b');await mkdir(a);await mkdir(b);
 await writeFile(path.join(a,'20261116-100000_手动保存.md'),'旧内容');
 await recordTreeHistory(a,'旧内容','重复');await recordTreeHistory(b,'另一棵树','保存');
 assert.equal((await listTreeHistory(a)).length,1);assert.equal((await listTreeHistory(b)).length,1);
 assert.equal(await readTreeHistory(a,'20261116-100000_手动保存.md'),'旧内容');
 assert.equal(await readTreeHistory(b,'20261116-100000_手动保存.md'),null);
});
