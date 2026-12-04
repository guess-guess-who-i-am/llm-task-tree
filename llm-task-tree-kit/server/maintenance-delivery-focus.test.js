import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,access,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {auditTurnMaintenance} from './maintenance.js';
const node=(id,result='尚未完成')=>`## ${id} - 当前任务\n- Problem: 完成用户功能\n- CurrentResult: ${result}\n`;
const graph=body=>`# LLM Task Graph\n${body}\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'delivery-focus-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'subtrees/nested'),{recursive:true});
 await writeFile(path.join(root,'task-tree.md'),graph(node('ROOT')+'- SubtreeFile: subtrees/branch.md\n- Folded: true\n'));
 await writeFile(path.join(root,'subtrees/branch.md'),graph(node('ROOT')+'- SubtreeFile: subtrees/nested/detail.md\n- Folded: true\n'));
 await writeFile(path.join(root,'subtrees/nested/detail.md'),graph(node('ROOT','已实现，真实发送仍未通过')));
 await writeFile(path.join(root,'subtrees/unrelated.md'),graph(node('ROOT','同名但不属于当前树')));
 await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[{id:'method',role:'method',path:'task-tree.md',flowEnabled:false}]}));
 return root;
}
for(const explicitFile of [false,true])test(`ordinary worker closes maintenance after authoritative folded update (${explicitFile?'explicit tree':'active tree'})`,async t=>{
 const root=await fixture(t);
 const args={projectRoot:root,executionNodeId:'ROOT',...(explicitFile?{executionTreeFile:'task-tree.md'}:{}),changedFiles:['src/result.js','subtrees/nested/detail.md']};
 const audited=await auditTurnMaintenance(args);
 assert.equal(audited.ok,true,JSON.stringify(audited.issues));
 await assert.rejects(access(path.join(root,'scripts/steps')),{code:'ENOENT'});
 assert.match(await readFile(path.join(root,'subtrees/nested/detail.md'),'utf8'),/真实发送仍未通过/);
});
for(const changedFile of ['subtrees/unrelated.md','subtrees/branch.md','task-tree.md'])test(`maintenance leaves authoritative knowledge unchanged after index activity (${changedFile})`,async t=>{
 const root=await fixture(t);
 const args={projectRoot:root,executionNodeId:'ROOT',executionTreeFile:'task-tree.md',changedFiles:['src/result.js',changedFile],completionReview:{verdict:'pass',reason:'声明完成'}};
 const audited=await auditTurnMaintenance(args);
 assert.deepEqual(audited.issues,[]);
 assert.match(await readFile(path.join(root,'subtrees/nested/detail.md'),'utf8'),/真实发送仍未通过/);
});
test('maintenance does not fabricate a pass or a step pack after the correct subtree update',async t=>{
 const root=await fixture(t),review={verdict:'failed',reason:'真实发送失败',evidence:['没有成功收据']};
 const args={projectRoot:root,executionNodeId:'ROOT',executionTreeFile:'task-tree.md',changedFiles:['src/result.js','subtrees/nested/detail.md'],completionReview:review};
 assert.equal((await auditTurnMaintenance(args)).ok,true);
 assert.equal(review.verdict,'failed');
 await assert.rejects(access(path.join(root,'scripts/steps')),{code:'ENOENT'});
});
