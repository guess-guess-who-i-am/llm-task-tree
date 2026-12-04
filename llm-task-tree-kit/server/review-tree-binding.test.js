import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,rm,symlink,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {resolveReviewTreeFile} from './review-tree-binding.js';

const exec=promisify(execFile);
const tree=(id='ROOT',child='')=>`# LLM Task Graph\n\n## ${id} - 实验室分工\n- Problem: 保留已整理的项目分工\n${child?'- SubtreeFile: '+child+'\n':''}\n# GraphState\n- Current: ${id}\n- Next: ${id}\n\n# Edges\n`;
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'review-tree-binding-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'subtrees'));
  await mkdir(path.join(root,'trees'));
  await mkdir(path.join(root,'llm-task-tree'));
  await writeFile(path.join(root,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:path.resolve(import.meta.dirname,'..')}));
  await writeFile(path.join(root,'task-tree.md'),tree('ROOT','subtrees/lab-overview.md'));
  await writeFile(path.join(root,'subtrees/lab-overview.md'),tree());
  await writeFile(path.join(root,'trees/other.md'),tree());
  await writeFile(path.join(root,'task-trees.json'),JSON.stringify({schema:'task-tree-registry/v1',activeMethod:'other',trees:[
    {id:'method',role:'method',path:'task-tree.md'},
    {id:'other',role:'method',path:'trees/other.md'}]}));
  await exec('git',['init','-q'],{cwd:root});
  await exec('git',['add','.'],{cwd:root});
  await exec('git',['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','baseline'],{cwd:root});
  const sourceCommit=(await exec('git',['rev-parse','HEAD'],{cwd:root})).stdout.trim();
  await rm(path.join(root,'subtrees/lab-overview.md'));
  await writeFile(path.join(root,'task-tree.md'),tree());
  return {root,options:{candidatePath:root,sourceCommit,treeId:'method',treeFile:'subtrees/lab-overview.md',nodeId:'ROOT'}};
}
async function hook(root,file,node='ROOT'){
  return new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[path.resolve(import.meta.dirname,'../templates/codex/hooks/turn-start.mjs')],{
      cwd:root,env:{...process.env,TASK_TREE_EXECUTION_SCOPE:''}
    },(error,stdout)=>error?reject(error):resolve(JSON.parse(stdout)));
    child.stdin.end(JSON.stringify({cwd:root,session_id:'binding',turn_id:'one',execution_mode:'review',execution_tree_file:file,execution_node_id:node}));
  });
}
test('review binding proves removed folded ROOT against baseline then runs real UserPromptSubmit',async t=>{
  const {root,options}=await fixture(t);
  await assert.rejects(hook(root,options.treeFile),/不能退回其它树/);
  assert.equal(await resolveReviewTreeFile(options),'task-tree.md');
  const result=await hook(root,await resolveReviewTreeFile(options));
  assert.match(result.hookSpecificOutput.additionalContext,/ROOT/);
  const marker=JSON.parse(await readFile(path.join(root,'.task-tree-maintenance/turns/binding-one.json'),'utf8'));
  assert.equal(marker.activeTreePath,'task-tree.md');
  assert.equal(marker.activeTreeId,'method');
});
test('review binding rejects arbitrary absent file even with a valid tree identity',async t=>{
  const {root,options}=await fixture(t);
  await assert.rejects(resolveReviewTreeFile({...options,treeFile:'subtrees/arbitrary.md'}),{code:'ENOENT'});
  await assert.rejects(hook(root,'subtrees/arbitrary.md'),/不能退回其它树/);
});
test('review binding rejects wrong node even when another registered tree has ROOT',async t=>{
  const {root,options}=await fixture(t);
  await writeFile(path.join(root,'task-tree.md'),tree('OTHER'));
  await assert.rejects(resolveReviewTreeFile(options),/缺少指定节点 ROOT/);
  await assert.rejects(hook(root,'task-tree.md'),/缺少指定节点 ROOT/);
});
test('review binding rejects missing registered tree and missing current registered file',async t=>{
  const {root,options}=await fixture(t);
  await assert.rejects(resolveReviewTreeFile({...options,treeId:'absent'}),{code:'TREE_NOT_FOUND'});
  await rm(path.join(root,'task-tree.md'));
  await assert.rejects(resolveReviewTreeFile(options),{code:'ENOENT'});
});
test('review binding rejects orphan baseline and symlink branch instead of accepting another ROOT',async t=>{
  const {root,options}=await fixture(t);
  await writeFile(path.join(root,'subtrees/orphan.md'),tree());
  await exec('git',['add','subtrees/orphan.md'],{cwd:root});
  await exec('git',['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','orphan'],{cwd:root});
  const sourceCommit=(await exec('git',['rev-parse','HEAD'],{cwd:root})).stdout.trim();
  await rm(path.join(root,'subtrees/orphan.md'));
  await assert.rejects(resolveReviewTreeFile({...options,sourceCommit,treeFile:'subtrees/orphan.md'}),{code:'ENOENT'});
  await symlink('../task-tree.md',path.join(root,'subtrees/link.md'));
  await assert.rejects(resolveReviewTreeFile({...options,treeFile:'subtrees/link.md'}),/符号链接/);
});
