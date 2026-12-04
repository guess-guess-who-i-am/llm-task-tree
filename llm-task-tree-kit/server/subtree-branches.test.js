import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSubtreeBranches} from './subtree-branches.js';
import {planSubtreeFold} from './subtree-fold.js';
import {parseTreeNodeFields} from './tree-quality.js';

const main='# LLM Task Graph\n## ROOT - 项目\n## N1 - 预约系统\n- Problem: 如何安排预约？\n# GraphState\n- Current: ROOT\n- Next: N1\n# Edges\n## E1 - 范围\n- Endpoints: ROOT, N1\n';
const children=[{id:'N1_TIME',title:'时段冲突检查',fields:{Problem:'怎样避免重复预约？',Metrics:'重叠时段不能同时预约。'}},{id:'N1_NOTIFY',title:'预约提醒',fields:{Problem:'怎样及时提醒？'}}];
test('named branches generate connected nodes without rewriting the parent or inventing progress',()=>{
 const proposed=buildSubtreeBranches(main,{rootId:'N1',children});
 const result=planSubtreeFold(main,proposed,{rootId:'N1',mode:'attach'});
 assert.equal(result.markdown,main);
 const nodes=parseTreeNodeFields(result.subtreeMarkdown);
 assert.deepEqual(nodes.map(n=>n.title),['预约系统','时段冲突检查','预约提醒']);
 assert.equal(nodes[1].fields.Completion,'未开始');
 assert.match(result.subtreeMarkdown,/- Endpoints: N1, N1_TIME/);
 assert.match(result.subtreeMarkdown,/- Endpoints: N1, N1_NOTIFY/);
});
test('branch replay preserves previous results; a second batch retains every existing branch',()=>{
 let first=buildSubtreeBranches(main,{rootId:'N1',children});
 first=first.replace('- Completion: 未开始','- Completion: 已完成\n- CurrentResult: 冲突检查通过。');
 const second=buildSubtreeBranches(main,{rootId:'N1',previous:first,children:[children[0],{id:'N1_CANCEL',title:'取消预约'}]});
 const nodes=parseTreeNodeFields(second);
 assert.equal(nodes.length,4);
 assert.equal(nodes.find(n=>n.id==='N1_TIME').fields.CurrentResult,'冲突检查通过。');
 assert.equal(nodes.find(n=>n.id==='N1_TIME').fields.Completion,'已完成');
 assert.equal((second.match(/- Endpoints: N1, N1_TIME/g)||[]).length,1);
});
test('generic root headings never erase the known topic; a meaningful supplied title is kept',()=>{
 const child='# LLM Task Graph Subtree\n> Fold root: N1\n## N1 - 子树\n## N1_A - 冲突检查\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n## EA - 范围\n- Endpoints: N1, N1_A\n';
 assert.equal(parseTreeNodeFields(planSubtreeFold(main,child,{rootId:'N1',mode:'attach'}).subtreeMarkdown)[0].title,'预约系统');
 assert.equal(parseTreeNodeFields(planSubtreeFold(main,child.replace('N1 - 子树','N1 - 预约与取消'),{rootId:'N1',mode:'attach'}).subtreeMarkdown)[0].title,'预约与取消');
});
test('attaching a branch preserves the existing subtree focus and user memo when the model omits them',()=>{
 const previous=buildSubtreeBranches(main,{rootId:'N1',children}).replace('- Next: N1','- Next: N1_TIME\n- NextPlan: 用户暂存要求');
 const proposed=buildSubtreeBranches(main,{rootId:'N1',children:[{id:'N1_CANCEL',title:'取消预约'}]});
 const result=planSubtreeFold(main,proposed,{rootId:'N1',previous,mode:'attach'});
 assert.match(result.subtreeMarkdown,/- Next: N1_TIME\n- NextPlan: 用户暂存要求/);
});
test('branch shorthand refuses ambiguous names, duplicate IDs and injected structure without losing existing data',()=>{
 for(const children of [[{id:'X',title:'子树'}],[{id:'X',title:'新节点'}],[{id:'X',title:'标题\n# Edges'}],[{id:'X',title:'有效主题',fields:{GraphState:'ROOT'}}],[{id:'X',title:'甲'},{id:'X',title:'乙'}]])
   assert.throws(()=>buildSubtreeBranches(main,{rootId:'N1',children}));
});
