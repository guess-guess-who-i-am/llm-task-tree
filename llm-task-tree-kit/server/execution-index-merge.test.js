import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

const run='11111111-2222-3333-4444-555555555555',id=`P_${run.replaceAll('-','')}`;
const file=`trees/parallel-${run}.md`;
const tree=(completion,result)=>`# LLM Task Graph\n## ${id} - 执行索引\n- Completion: ${completion}\n- CurrentResult: 本轮 1 个分支；完整进度见并行运行窗口。\n## ${id}_a - 分支\n- Completion: ${completion}\n- Problem: 保留同一个业务目标\n- CurrentResult: ${result}\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;
for(const added of [false,true])test(`real Git ${added?'add/add':'existing'} execution-state conflict needs no resolver and retains product delta`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'execution-index-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'trees'));await writeFile(path.join(root,'README.md'),'unchanged\n');
 if(!added)await writeFile(path.join(root,file),tree('未开始','宿主正在推进本分支，尚未交付。'));
 const ws=createGitWorkspaceManager({projectRoot:root}),s=await ws.prepare('fixture');
 const worker=await ws.createWorker('fixture','node',s.snapshotCommit);
 const live=tree('需重做','本轮未获验收，失败原因与保留成果见并行运行窗口。');
 await mkdir(path.join(worker,'trees'),{recursive:true});await mkdir(path.join(s.integrationPath,'trees'),{recursive:true});
 await writeFile(path.join(worker,file),tree('进行中','本分支已实施并整合，待整体最终验收。'));
 await writeFile(path.join(worker,'result.txt'),'real worker product\n');
 const commit=await ws.commit(worker,'worker delta',s.snapshotCommit);
 await writeFile(path.join(s.integrationPath,file),live);
 await gitCommand(s.integrationPath,['add',file]);await gitCommand(s.integrationPath,['-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-m','live host projection']);
 const result=await ws.integrate(s.integrationPath,commit,s.snapshotCommit);
 assert.deepEqual(result.conflicts,[]);
 assert.equal(await readFile(path.join(s.integrationPath,file),'utf8'),live);
 assert.equal(await readFile(path.join(s.integrationPath,'result.txt'),'utf8'),'real worker product\n');
 assert.equal(await gitCommand(s.integrationPath,['ls-files','-u']),'');
});
