import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/tree-layout.js';
const layout=globalThis.TaskTreeLayout;
const star=n=>new Map([['ROOT',Array.from({length:n},(_,i)=>'N'+i)],...Array.from({length:n},(_,i)=>['N'+i,[]])]);
test('wide fanout fits a bounded multirow layout without changing ownership or reading sequence',()=>{
 const adjacency=star(33),before=JSON.stringify([...adjacency]);
 const p=layout.layoutContourTree({rootId:'ROOT',adjacency,widthOf:()=>360,heightOf:()=>180,aspectRatio:1.8});
 const boxes=[...p].map(([id,v])=>({id,...v,right:v.x+360,bottom:v.y+180}));
 const width=Math.max(...boxes.map(b=>b.right))-Math.min(...boxes.map(b=>b.x));
 const height=Math.max(...boxes.map(b=>b.bottom))-Math.min(...boxes.map(b=>b.y));
 assert.ok(width/height<2.6,JSON.stringify({width,height}));
 for(let i=0;i<boxes.length;i++)for(const b of boxes.slice(i+1)){const a=boxes[i];assert.ok(a.right<=b.x||b.right<=a.x||a.bottom<=b.y||b.bottom<=a.y,`${a.id} overlaps ${b.id}`);}
 const order=boxes.filter(b=>b.id!=='ROOT').sort((a,b)=>a.y-b.y||a.x-b.x).map(b=>b.id);
 assert.deepEqual(order,adjacency.get('ROOT'));assert.equal(JSON.stringify([...adjacency]),before);
});
test('already wrapped numbered siblings do not trigger perpetual auto-save relayout',()=>{
 const nodes=[{id:'ROOT'},{id:'N1',title:'01 第一',x:0,y:200},{id:'N2',title:'02 第二',x:400,y:200},{id:'N3',title:'03 第三',x:0,y:400}];
 assert.equal(layout.hasNumberedOrderConflict({nodes,adjacency:new Map([['ROOT',['N1','N2','N3']]])}),false);
});
await import('../public/tree-presentation.js');
const presentation=globalThis.TaskTreePresentation;
test('empty and duplicate execution labels are explained by actual content without fabricated progress',()=>{
 const node={id:'R',title:'<填写你的项目目标>的执行分支',currentResult:'本轮已交付 2/2 个执行分支'};
 const a=presentation.overview(node,{children:[{id:'a',title:'公司宣传页面'},{id:'b',title:'商品购买流程'}]});
 const b=presentation.overview(node,{children:[{id:'a',title:'公众内容发现'}]});
 assert.match(a.title,/公司宣传页面/);assert.equal(a.summary,'');assert.notEqual(a.title,b.title);
 assert.doesNotMatch(a.summary,/已交付/);assert.equal(node.title,'<填写你的项目目标>的执行分支');
 assert.match(presentation.overview({title:'<填写你的项目目标>',problem:'如何制作可复用的中文网页？'}).title,/中文网页/);
 assert.equal(presentation.overview({id:'R',title:'旧题目',currentResult:'旧结果'},{rootNode:{id:'R',title:'新题目',currentResult:'已核对的最新结果'}}).summary,'已核对的最新结果');
});
test('overview omits generated child-topic lists and repeated title text but retains real findings',()=>{
 const title='构造独立现实多步骤留出任务与可信业务评价';
 const node={id:'R',title,currentResult:title};
 const children=[{id:'R',title},{id:'C',title}];
 assert.equal(presentation.overview(node,{children}).summary,'');
 assert.equal(presentation.overview({...node,currentResult:'子主题：'+title},{children}).summary,'');
 assert.equal(presentation.overview({...node,currentResult:'已核对真实留出任务，可信业务评价仍待完成。'},{children}).summary,'已核对真实留出任务，可信业务评价仍待完成。');
});
test('only evidence-free single-child shells are skipped; real parent decisions and relationships remain visible',()=>{
 const parsed={nodes:[{id:'R',title:'本轮并行任务',currentResult:'本轮 1 个分支'},{id:'C',title:'真实主题',subtreeFile:'subtrees/C.md'}],edges:[{endpoints:['R','C']}],graphState:{}};
 assert.equal(presentation.transparentChild(parsed,'R')?.id,'C');
 parsed.nodes[0].problem='比较两种方案后选择中文页面，保留授权边界';
 assert.equal(presentation.transparentChild(parsed,'R'),null);
 parsed.nodes[0].problem='';parsed.graphState.chain='R,C';assert.equal(presentation.transparentChild(parsed,'R'),null);
 const single={nodes:[{id:'R',title:'研究主题',subtreeFile:'subtrees/R.md'}],edges:[],graphState:{}};
 assert.equal(presentation.transparentChild(single,'R')?.id,'R');
 single.nodes[0].notes='独立的授权约束';assert.equal(presentation.transparentChild(single,'R'),null);
});
const {syncSubtreeSummary}=await import('./subtree-summary.js');
test('a parent index receives the actual child title, question and conclusion without copying long details',()=>{
 const parent='# LLM Task Graph\n## ROOT - 项目\n## N1 - <填写你的项目目标>的执行分支\n- SubtreeFile: subtrees/N1.md\n- Notes: 保留父层说明\n# GraphState\n- Next: ROOT\n# Edges\n';
 const child='# LLM Task Graph Subtree\n## N1 - 中文宣传页\n- Problem: 中文用户怎样理解主要动作？\n- Approach: 完整实现细节保留在子树\n- CurrentResult: 页面已交付，真人理解尚未验证。\n- Completion: 已完成\n# GraphState\n- Next: N1\n# Edges\n';
 const result=syncSubtreeSummary(parent,child,'N1');
 assert.match(result.markdown,/N1 - 中文宣传页/);assert.match(result.markdown,/- Problem: 中文用户/);assert.match(result.markdown,/- CurrentResult: 页面已交付/);
 assert.match(result.markdown,/- Notes: 保留父层说明/);assert.match(result.markdown,/- Next: ROOT/);assert.doesNotMatch(result.markdown,/完整实现细节/);
 assert.equal(syncSubtreeSummary(result.markdown,child,'N1').markdown,result.markdown);
 const literalParent=parent.replace('## N1 -','## Nx1 - 不应修改\n## N.1 -');
 const literalChild=child.replaceAll('N1','N.1');
 const literalResult=syncSubtreeSummary(literalParent,literalChild,'N.1');
 assert.match(literalResult.markdown,/## Nx1 - 不应修改/);assert.match(literalResult.markdown,/## N\.1 - 中文宣传页/);
});
test('saved nonoverlapping large boxes cannot conceal overlap after actual compact content is measured',()=>{
 const nodes=[{id:'ROOT',x:400,y:100},{id:'N1',x:420,y:300}];
 assert.equal(layout.hasOverlappingPositions({nodes,widthOf:()=>380,heightOf:()=>340}),true);
 nodes[1].y=500;assert.equal(layout.hasOverlappingPositions({nodes,widthOf:()=>380,heightOf:()=>340}),false);
});
