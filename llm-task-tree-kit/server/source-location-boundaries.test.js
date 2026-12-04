import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {restoreLinkedTreeNode,findLinkedTreeNode} from './tree-node-location.js';
import {resolveExecutionTree} from './execution-tree-context.js';

const tree=nodes=>`# LLM Task Graph\n${nodes}\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
async function fixture(t){
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'source-boundary-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await mkdir(path.join(projectRoot,'subtrees'));
  return projectRoot;
}

test('execution Hook accepts a node in the exact assigned unregistered linked subtree',async t=>{
  const projectRoot=await fixture(t);
  await writeFile(path.join(projectRoot,'subtrees/worker.md'),tree('## WORK - 当前分支\n- SubtreeFile: subtrees/detail.md'));
  await writeFile(path.join(projectRoot,'subtrees/detail.md'),tree('## WORK - 分支详情\n## LEAF - 实际目标'));
  const selected=await resolveExecutionTree({projectRoot,executionTreeFile:'subtrees/worker.md',executionNodeId:'LEAF'});
  assert.equal(selected.path,'subtrees/worker.md');
  await assert.rejects(resolveExecutionTree({projectRoot,executionTreeFile:'subtrees/worker.md',executionNodeId:'OTHER'}),/缺少指定节点/);
});

test('restoring one folded target neither reads nor copies unrelated sibling trees',async t=>{
  const projectRoot=await fixture(t),reads=[];
  const sources={
    'trees/selected.md':tree('## ROOT - 总目标\n## OTHER - 无关任务\n- SubtreeFile: subtrees/other.md\n## TARGET - 当前任务\n- SubtreeFile: subtrees/target.md'),
    'subtrees/target.md':tree('## TARGET - 当前任务详情'),
    'subtrees/other.md':tree('## OTHER - 无关任务详情')
  };
  const result=await restoreLinkedTreeNode({projectRoot,treeFile:'trees/selected.md',readMissing:async file=>{
    reads.push(file);return sources[file];
  }},'TARGET');
  assert.equal(result.location.path,'subtrees/target.md');
  assert.deepEqual(reads,['trees/selected.md','subtrees/target.md']);
  assert.deepEqual(result.restoredPaths,reads);
  await assert.rejects(readFile(path.join(projectRoot,'subtrees/other.md')),{code:'ENOENT'});
});

test('source lookup rejects symlinks on the selected path even without recovery',async t=>{
  const projectRoot=await fixture(t);
  await writeFile(path.join(projectRoot,'subtrees/real.md'),tree('## TARGET - 真实节点'));
  await symlink('real.md',path.join(projectRoot,'subtrees/link.md'));
  await assert.rejects(findLinkedTreeNode({projectRoot,treeFile:'subtrees/link.md'},'TARGET'),/符号链接/);
});

test('searching a nested target restores its route but never publishes inspected dead ends',async t=>{
  const projectRoot=await fixture(t);
  const sources={
    'trees/selected.md':tree('## ROOT - 总目标\n## OTHER - 无关任务\n- SubtreeFile: subtrees/other.md\n## GROUP - 目标分组\n- SubtreeFile: subtrees/group.md'),
    'subtrees/other.md':tree('## OTHER - 无关任务详情'),
    'subtrees/group.md':tree('## GROUP - 目标分组\n## TARGET - 实际目标')
  };
  const result=await restoreLinkedTreeNode({projectRoot,treeFile:'trees/selected.md',readMissing:async file=>sources[file]},'TARGET');
  assert.equal(result.location.path,'subtrees/group.md');
  assert.deepEqual(result.restoredPaths,['trees/selected.md','subtrees/group.md']);
  await assert.rejects(readFile(path.join(projectRoot,'subtrees/other.md')),{code:'ENOENT'});
});
