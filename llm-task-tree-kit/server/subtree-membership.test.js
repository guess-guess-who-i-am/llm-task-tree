import test from 'node:test';
import assert from 'node:assert/strict';
import {readSubtreeMembership,planSubtreeMembership,membershipRevision} from './subtree-membership.js';
import {parseTreeNodeFields} from './tree-quality.js';
const node=(id,extra='')=>`## ${id} - 节点${id}\n- Problem: 问题${id}\n- Notes:\n  - 第一条完整事实\n  - 第二条事实\n${extra}\n`;
const edge=(id,a,b)=>`## ${id} - 原有关系\n- Endpoints: ${a}, ${b}\n- Label: 不改业务意义\n`;
const graph=(ids,edges,root='ROOT')=>`# LLM Task Graph\n${ids.map(id=>node(id)).join('')}# GraphState\n- Current: ${root}\n- Next: ${root}\n- NextPlan: 用户备忘\n# Edges\n${edges.join('')}`;
const parent=graph(['ROOT','X','A','B','C'],[edge('E0','ROOT','X'),edge('E1','X','A'),edge('E2','X','B'),edge('E3','ROOT','C')]);
const options=childNodeIds=>({rootId:'X',path:'subtrees/X.md',childNodeIds});
const ids=md=>parseTreeNodeFields(md).map(n=>n.id);

test('explicit membership selects a strict subset and preserves exact node facts, edges and focus',()=>{
  const result=planSubtreeMembership(parent,'',options(['A']));assert.equal(result.ok,true);
  assert.deepEqual(ids(result.parentMarkdown),['ROOT','X','B','C']);assert.deepEqual(ids(result.childMarkdown),['X','A']);
  assert.match(result.parentMarkdown,/- Endpoints: X, B/);assert.match(result.childMarkdown,/- Endpoints: X, A/);
  assert.match(result.childMarkdown,/  - 第一条完整事实\n  - 第二条事实/);
  assert.match(result.parentMarkdown,/- Current: ROOT\n- Next: ROOT\n- NextPlan: 用户备忘/);
  assert.deepEqual(result.movedIn,['A']);assert.deepEqual(result.movedOut,[]);
});
test('a second edit moves old child out while bringing an external node in without retaining stale selection',()=>{
  const first=planSubtreeMembership(parent,'',options(['A']));
  const second=planSubtreeMembership(first.parentMarkdown,first.childMarkdown,options(['B']));assert.equal(second.ok,true);
  assert.deepEqual(ids(second.childMarkdown),['X','B']);assert.ok(ids(second.parentMarkdown).includes('A'));
  assert.deepEqual(second.movedIn,['B']);assert.deepEqual(second.movedOut,['A']);
  const before=readSubtreeMembership(first.parentMarkdown,first.childMarkdown,options());
  assert.equal(before.nodes.find(n=>n.id==='A').location,'child');assert.equal(before.nodes.find(n=>n.id==='ROOT').locked,true);
  assert.notEqual(membershipRevision(parent,''),before.revision);
});
test('nested folded branches move as intact references and can be moved back',()=>{
  const nested=parent.replace(node('A'),node('A','- Folded: true\n- SubtreeFile: subtrees/deeper.md\n- SubtreeCount: 5'));
  const first=planSubtreeMembership(nested,'',options(['A']));assert.equal(first.ok,true);assert.match(first.childMarkdown,/- Folded: true\n- SubtreeFile: subtrees\/deeper.md\n- SubtreeCount: 5/);
  const second=planSubtreeMembership(first.parentMarkdown,first.childMarkdown,options([]));assert.equal(second.ok,true);assert.match(second.parentMarkdown,/- SubtreeFile: subtrees\/deeper.md/);
  assert.deepEqual(ids(second.childMarkdown),['X']);
});
test('a relation crossing the selected boundary is reported with endpoints, never silently dropped',()=>{
  const withCross=parent+edge('E_CROSS','A','B');const result=planSubtreeMembership(withCross,'',options(['A']));
  assert.equal(result.ok,false);assert.match(result.blockers.join('\n'),/E_CROSS.*A.*B/);
  assert.equal(planSubtreeMembership(withCross,'',options(['A','B'])).ok,true);
});
test('invalid, disconnected, duplicate and root memberships cannot become a valid plan',()=>{
  assert.throws(()=>planSubtreeMembership(parent,'',options(['MISSING'])),/找不到/);
  assert.throws(()=>planSubtreeMembership(parent,'',options(['ROOT'])),/画布的根/);
  assert.throws(()=>planSubtreeMembership(parent,'',options(['A','A'])),/无重复/);
  assert.throws(()=>planSubtreeMembership(parent,'',options('A')),/数组/);
  assert.equal(planSubtreeMembership(parent,'',options(['C'])).ok,false);
  const first=planSubtreeMembership(parent,'',options(['A']));
  assert.throws(()=>planSubtreeMembership(parent,first.childMarkdown,options(['A'])),/同时存在/);
});
test('new selection suggestions are only a default; existing child selection is authoritative',()=>{
  const view=readSubtreeMembership(parent,'',options());assert.deepEqual(view.nodes.filter(n=>n.selected&&!n.locked).map(n=>n.id),['A','B']);
  const first=planSubtreeMembership(parent,'',options(['A']));
  const old=readSubtreeMembership(first.parentMarkdown,first.childMarkdown,options());assert.deepEqual(old.nodes.filter(n=>n.selected).map(n=>n.id),['A']);
});
test('edge ID collisions on moving out preserve both relationships with deterministic IDs',()=>{
  const first=planSubtreeMembership(parent,'',options(['A']));
  const child=first.childMarkdown.replace('## E1 -','## E2 -');
  const result=planSubtreeMembership(first.parentMarkdown,child,options([]));assert.equal(result.ok,true);
  assert.match(result.parentMarkdown,/## E2 -/);assert.match(result.parentMarkdown,/## E2_move_2 -/);
  assert.match(result.parentMarkdown,/- Endpoints: X, A/);assert.match(result.parentMarkdown,/- Endpoints: X, B/);
});
test('moving the child focus out requires the user to choose another focus first',()=>{
 const first=planSubtreeMembership(parent,'',options(['A']));
 const child=first.childMarkdown.replace('- Next: X','- Next: A');
 const plan=planSubtreeMembership(first.parentMarkdown,child,options([]));assert.equal(plan.ok,false);assert.match(plan.blockers.join('\n'),/焦点.*A/);
});
test('moving the parent focus into a child cannot leave an invalid parent execution target',()=>{
 for(const field of ['Current','Next','Chain','ChainForceNext']){
   const focused=parent.replace('# GraphState',`# GraphState\n- ${field}: A`);
   const plan=planSubtreeMembership(focused,'',options(['A']));
   assert.equal(plan.ok,false,field);assert.match(plan.blockers.join('\n'),/焦点.*A/);
 }
});
