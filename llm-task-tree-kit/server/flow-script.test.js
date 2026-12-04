import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm}from'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import{parseFlowMarkdown,autoBuildFlowScript,collectFlowNodeIds,computeFlowDrift,buildExecutionCatalog,syncFlowBlockStatuses}from'./flow-script.js';
const markdown=`# LLM Task Graph
## ROOT - 报告系统
- Completion: 进行中
## CLIN - 临床证据
- Completion: 未开始
## MODAL - 多模态
- Completion: 未开始
## ENGINE - 原型
- Completion: 进行中
## VERIFY - 交付核验
- Completion: 未开始
# GraphState
- Current: ROOT
- Next: ENGINE
# Edges
## E1 - 关系
- Endpoints: ROOT, CLIN
`;
test('project rebuild includes descriptive node IDs in declared order and preserves focus',()=>{
 const parsed=parseFlowMarkdown(markdown),built=autoBuildFlowScript(parsed,'project');
 assert.deepEqual(collectFlowNodeIds(built.blocks),['ROOT','CLIN','MODAL','ENGINE','VERIFY']);
 assert.equal(built.focusId,'ENGINE');
 assert.equal(computeFlowDrift(parsed,built.blocks).drifted,false);
});
test('drift reports every descriptive node missing from a ROOT-only flow',()=>{
 const drift=computeFlowDrift(parseFlowMarkdown(markdown),[{type:'task',nodeId:'ROOT',status:'active'}]);
 assert.deepEqual(drift.missingInFlow,['CLIN','MODAL','ENGINE','VERIFY']);
 assert.equal(drift.drifted,true);
});
test('semantic IDs with hyphens and unicode are executable rather than silently omitted',()=>{
 const parsed=parseFlowMarkdown('# LLM Task Graph\n## 数据输入 - 数据输入\n- Completion: 进行中\n## report-build - 报告\n- Completion: 未开始\n# GraphState\n- Next: report-build\n# Edges\n');
 const built=autoBuildFlowScript(parsed,'project');
 assert.deepEqual(collectFlowNodeIds(built.blocks),['数据输入','report-build']);
 assert.equal(built.focusId,'report-build');
});
test('existing numbered details and explicitly classified reference nodes stay represented',()=>{
 const parsed=parseFlowMarkdown('# LLM Task Graph\n## ROOT - 主任务\n- Completion: 进行中\n## N1 - 阶段\n- Completion: 进行中\n## N1a - 细节\n- Completion: 未开始\n## N3 - 阶段\n- Completion: 未开始\n## N3a - 参考\n- Completion: 未开始\n# GraphState\n- Next: N1a\n# Edges\n');
 const ids=collectFlowNodeIds(autoBuildFlowScript(parsed,'project').blocks);
 assert.ok(ids.includes('N1a'));assert.ok(ids.includes('N3a'));
});
test('catalog follows the selected tree links recursively without importing another tree or archived worker',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'flow-owner-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'subtrees'));
 const treeFile=path.join(root,'task-tree.md');
 await writeFile(treeFile,'# LLM Task Graph\n## ROOT - 主树\n- SubtreeFile: subtrees/a.md\n# GraphState\n- Next: ROOT\n# Edges\n');
 await writeFile(path.join(root,'subtrees/a.md'),'# LLM Task Graph\n## CHILD - 已关联\n- SubtreeFile: subtrees/b.md\n# GraphState\n# Edges\n');
 await writeFile(path.join(root,'subtrees/b.md'),'# LLM Task Graph\n## LEAF - 递归关联\n- SubtreeFile: subtrees/a.md\n# GraphState\n# Edges\n');
 await writeFile(path.join(root,'subtrees/unrelated.md'),'# LLM Task Graph\n## OTHER - 别的树\n# GraphState\n# Edges\n');
 const catalog=await buildExecutionCatalog({projectRoot:root,treeFile,subtreesDir:path.join(root,'subtrees')});
 assert.deepEqual(catalog.nodes.map(n=>n.id),['ROOT','CHILD','LEAF']);
 assert.equal(computeFlowDrift(catalog,autoBuildFlowScript(catalog,'project').blocks).drifted,false);
 const selected=await buildExecutionCatalog({projectRoot:root,treeFile:path.join(root,'subtrees/unrelated.md'),subtreesDir:path.join(root,'subtrees')});
 assert.deepEqual(selected.nodes.map(n=>n.id),['OTHER']);
});

test('nested task statuses are diagnosed and synchronized in every body and elseBody without changing structure',()=>{
 const parsed=parseFlowMarkdown(markdown);
 const blocks=[{id:'start',type:'task',nodeId:'ROOT',status:'active'},
  {id:'branch',type:'ifElse',condition:'ready',body:[{type:'repeat',times:2,body:[
   {id:'c',type:'task',nodeId:'CLIN',status:'done'},
   {id:'m',type:'task',nodeId:'MODAL',status:'pending'}]}],elseBody:[
    {id:'e',type:'task',nodeId:'ENGINE',status:'pending'},
    {type:'forever',body:[{id:'v',type:'task',nodeId:'VERIFY',status:'active'}]}]}];
 const before=JSON.stringify(blocks),drift=computeFlowDrift(parsed,blocks);
 assert.deepEqual(drift.statusMismatch.map(x=>x.nodeId),['CLIN','ENGINE','VERIFY']);
 const synced=syncFlowBlockStatuses(parsed,blocks);
 assert.equal(synced.changed,3);assert.equal(JSON.stringify(blocks),before);
 assert.deepEqual(collectFlowNodeIds(synced.blocks),collectFlowNodeIds(blocks));
 assert.equal(synced.blocks[1].condition,'ready');assert.equal(synced.blocks[1].body[0].times,2);
 assert.deepEqual(computeFlowDrift(parsed,synced.blocks).statusMismatch,[]);
 assert.equal(syncFlowBlockStatuses(parsed,synced.blocks).changed,0);
});

test('an auto-built numbered flow with grouped children, reference and parallel nodes does not report its own layout as drift',()=>{
 const parsed=parseFlowMarkdown('# LLM Task Graph\n## ROOT - 主任务\n- Completion: 进行中\n## N1 - 阶段\n- Completion: 进行中\n## N1a - 细节\n- Completion: 未开始\n## N1b - 细节\n- Completion: 已完成\n## N3 - 阶段\n- Completion: 未开始\n## N3a - 参考\n- Completion: 未开始\n## N7a - 并行任务\n- Completion: 未开始\n# GraphState\n- Next: N1a\n# Edges\n');
 const built=autoBuildFlowScript(parsed,'project'),drift=computeFlowDrift(parsed,built.blocks);
 assert.equal(drift.drifted,false,JSON.stringify(drift));
 const withoutChild=structuredClone(built.blocks);withoutChild.find(b=>b.type==='repeat').body.pop();
 assert.deepEqual(computeFlowDrift(parsed,withoutChild).missingInFlow,['N1b']);
});
