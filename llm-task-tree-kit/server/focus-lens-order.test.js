import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import '../public/tree-layout.js';

const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const declarations = [...source.matchAll(/^function (\w+)\(/gm)];
function relations(nodes, edges, focus) {
  const before = JSON.stringify({nodes, edges});
  const context = vm.createContext({nodes, edges, TaskTreeLayout: globalThis.TaskTreeLayout});
  for (const name of ['buildSpanningTreeAdjacency', 'focusLensRelations']) {
    const index = declarations.findIndex(match => match[1] === name);
    assert.notEqual(index, -1);
    vm.runInContext(source.slice(declarations[index].index, declarations[index + 1]?.index ?? source.length), context);
  }
  const actual = JSON.parse(JSON.stringify(context.focusLensRelations(focus)));
  assert.equal(JSON.stringify({nodes, edges}), before, 'reading order must not mutate graph data');
  return actual;
}

test('numbered hospital modules follow document order rather than internal alphabetic IDs', () => {
  const nodes = [
    {id:'ROOT'}, {id:'HOSP_HOME',title:'01 首页'},
    {id:'HOSP_ACCEPT',title:'02 项目受理'}, {id:'HOSP_MASTER',title:'03 项目主档'},
    {id:'HOSP_SUMMARY',title:'04 方案摘要'}, {id:'HOSP_APPROVAL',title:'05 立项审批'}
  ];
  const edges = nodes.slice(1).reverse().map(n => ({id:'E_'+n.id,endpoints:['ROOT',n.id]}));
  assert.deepEqual(relations(nodes,edges,'ROOT'), {
    parents:[], children:nodes.slice(1).map(n=>n.id)
  });
});

test('subtree tasks retain their written sequence, including task 2 before task 10', () => {
  const nodes = [{id:'HOSP_DRUG'}, ...Array.from({length:12},(_,i)=>({id:'HOSP_DRUG_'+(i+1)}))];
  const edges = nodes.slice(1).map(n=>({id:'E_'+n.id,endpoints:[n.id,'HOSP_DRUG']}));
  assert.deepEqual(relations(nodes,edges,'HOSP_DRUG').children,nodes.slice(1).map(n=>n.id));
  assert.deepEqual(relations(nodes,edges,'HOSP_DRUG_2'),{parents:['HOSP_DRUG'],children:[]});
});

test('empty graphs and absent focus keep empty relations', () => {
  assert.deepEqual(relations([],[],'ROOT'),{parents:[],children:[]});
  assert.deepEqual(relations([{id:'ROOT'}],[],''),{parents:[],children:[]});
});

test('shuffled numbered titles share ascending canvas and lens order despite unrelated IDs',()=>{
 const children=[{id:'Z',title:'02 第二'},{id:'B',title:'10 第十'},{id:'A',title:'01 第一'}];
 const nodes=[{id:'ROOT'},...children],edges=children.map(n=>({id:'E'+n.id,endpoints:['ROOT',n.id]}));
 const adjacency=globalThis.TaskTreeLayout.buildSpanningTreeAdjacency({nodeIds:nodes.map(n=>n.id),nodes,edges,rootId:'ROOT'});
 assert.deepEqual(adjacency.get('ROOT'),['A','Z','B']);
 assert.deepEqual(relations(nodes,edges,'ROOT').children,['A','Z','B']);
 const positions=globalThis.TaskTreeLayout.layoutContourTree({rootId:'ROOT',adjacency,widthOf:()=>100,heightOf:()=>80});
 assert.ok(positions.get('A').x<positions.get('Z').x&&positions.get('Z').x<positions.get('B').x);
});

test('natural internal codes order task 2 before task 10 independent of insertion',()=>{
 const nodes=[{id:'ROOT'},...['TASK_10','TASK_2','TASK_1'].map(id=>({id}))];
 const edges=nodes.slice(1).map(n=>({endpoints:['ROOT',n.id]}));
 assert.deepEqual(relations(nodes,edges,'ROOT').children,['TASK_1','TASK_2','TASK_10']);
});

test('focus selection cannot reshuffle automatic layout',()=>{
 const at=declarations.findIndex(m=>m[1]==='layoutAsTree');
 assert.doesNotMatch(source.slice(declarations[at].index,declarations[at+1].index),/prioritizeFocusSpine/);
});

test('old inverted coordinates are detected while unnumbered manual layouts remain valid',()=>{
 const nodes=[{id:'ROOT',x:100},{id:'first',title:'01 首页',x:800},{id:'second',title:'02 受理',x:20}];
 const edges=nodes.slice(1).map(n=>({endpoints:['ROOT',n.id]}));
 const adjacency=globalThis.TaskTreeLayout.buildSpanningTreeAdjacency({nodeIds:nodes.map(n=>n.id),nodes,edges,rootId:'ROOT'});
 assert.equal(globalThis.TaskTreeLayout.hasNumberedOrderConflict({nodes,adjacency}),true);
 nodes[1].x=0;nodes[2].x=200;
 assert.equal(globalThis.TaskTreeLayout.hasNumberedOrderConflict({nodes,adjacency}),false);
 nodes[1].title='首页';nodes[2].title='受理';nodes[1].x=800;
 assert.equal(globalThis.TaskTreeLayout.hasNumberedOrderConflict({nodes,adjacency}),false);
});

test('fullwidth and nested codes sort numerically and root identity stays fixed',()=>{
 const children=[{id:'a',title:'１.１０ 第十节'},{id:'b',title:'1.2 第二节'},{id:'c',title:'２ 第二章'}];
 assert.deepEqual([...children].sort(globalThis.TaskTreeLayout.compareNodes).map(n=>n.id),['b','a','c']);
 assert.equal(globalThis.TaskTreeLayout.compareNodeIds('ROOT','ROOT'),0);
});

test('SVG export uses the same numbered sibling order as the canvas',async()=>{
 const {buildTreeGraphSvg}=await import('../public/graph-export.js');
 const nodes=[{id:'ROOT'}, {id:'Z',title:'2 第二'}, {id:'A',title:'10 第十'}, {id:'B',title:'1 第一'}];
 const edges=nodes.slice(1).map(n=>({endpoints:['ROOT',n.id]}));
 const svg=buildTreeGraphSvg({nodes,edges});
 const positions=new Map([...svg.matchAll(/<g data-node-id="([^"]+)" transform="translate\(([\d.]+)/g)].map(m=>[m[1],Number(m[2])]));
 assert.ok(positions.get('B')<positions.get('Z')&&positions.get('Z')<positions.get('A'));
});
