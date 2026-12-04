import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseTreeNodeFields} from '../server/tree-quality.js';
import {assertRenderableTree} from '../server/tree-write-safety.js';

// Publish only this explicit reference tree through the actual IDE. Existing
// node/field changes come from persisted API receipts, never from this plan.
const prepared=path.resolve(process.argv[2] || '');
if(!process.argv[2])throw new Error('需要完整准备区路径');
const base=process.env.DOCTOR_IDE_URL || 'http://127.0.0.1:60619';
const treeId='doctor-workflow';
const destination=path.join(prepared,'docs/doctor-workflow');
let receipts=[];
try{const prior=JSON.parse(await fs.readFile(path.join(destination,'write-receipts.json'),'utf8'));if(prior.treeId!==treeId)throw new Error('回执不属于医生树');receipts=prior.receipts;}catch(error){if(error.code!=='ENOENT')throw error;}
const api=async(route,body)=>{
  const response=await fetch(base+route,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
  const result=await response.json();
  if(!response.ok || result.ok===false)throw new Error(`${route}: ${JSON.stringify(result)}`);
  return result;
};
const initial=await api('/api/tree?tree='+treeId);
const originalEdges=initial.markdown.match(/^# Edges[^]*$/m)?.[0];
const originalState=initial.markdown.match(/^# GraphState[^]*?(?=^# Edges)/m)?.[0];
const originalIds=[...initial.markdown.split(/^# GraphState/m)[0].matchAll(/^## (\S+) -/gm)].map(m=>m[1]);
if(originalIds.length!==17 || originalIds[0]!=='DOC_ROOT')throw new Error('医生主干不是预期的17节点，停止以防误写');
async function record(operation,result){
  receipts.push({operation,...result});
  await fs.writeFile(path.join(destination,'write-receipts.json'),JSON.stringify({treeId,base,receipts},null,2)+'\n');
  const report=['# 医生流程树：真实 IDE 保存回执','', '下面只列API实际返回的持久化变化；空值记为“（空）”。准备区差异不作为保存证据。',''];
  for(const receipt of receipts){
    report.push(`## ${receipt.operation}`,'');
    for(const change of receipt.changes || [])report.push(`### ${change.path || receipt.path || 'trees/doctor-workflow.md'} · ${change.nodeId} · ${change.field}`,'','旧值：',change.before || '（空）','','→ 新值：',change.after || '（空）','');
  }
  await fs.writeFile(path.join(destination,'write-receipts.md'),report.join('\n')+'\n');
}
const files=(await fs.readdir(path.join(prepared,'subtrees'))).filter(p=>/^doctor-.*\.md$/.test(p)).sort();
const documents=new Map(await Promise.all(files.map(async file=>[file,await fs.readFile(path.join(prepared,'subtrees',file),'utf8')])));
const migration=new Map();
for(const markdown of documents.values())for(const {id} of parseTreeNodeFields(markdown))if(!/^[A-Za-z0-9_-]+$/.test(id))migration.set(id,`${id.match(/^DOC_S\d+/)?.[0] || 'DOC'}_X${createHash('sha256').update(id).digest('hex').slice(0,10)}`);
const replaceIds=text=>[...migration].sort((a,b)=>b[0].length-a[0].length).reduce((result,[from,to])=>result.split(from).join(to),text);
for(const [file,text] of documents){
  let markdown=replaceIds(text);
  const at=markdown.search(/^# Edges\s*$/m);
  if(at<0)throw new Error(`缺少边区段：${file}`);
  markdown=markdown.slice(0,at)+markdown.slice(at).replace(/^## (\S+)(?= -)/gm,(match,id)=>/^E[A-Za-z0-9_-]*$/.test(id)?match:`## E_DOC_${createHash('sha256').update(file+'\0'+id).digest('hex').slice(0,16)}`);
  assertRenderableTree(markdown);
  if(Buffer.byteLength(markdown)>12288)throw new Error(`文件超出12KiB：${file}`);
  documents.set(file,markdown);
}
await fs.writeFile(path.join(destination,'node-id-migration.json'),JSON.stringify({reason:'保留中文标题与内容，将不兼容的内部ID及全部引用同步迁移',mapping:Object.fromEntries(migration)},null,2)+'\n');
for(const file of (await fs.readdir(path.join(destination,'parts'))).filter(name=>name.endsWith('.coverage.json'))){
  const full=path.join(destination,'parts',file);
  await fs.writeFile(full,replaceIds(await fs.readFile(full,'utf8')));
}
for(const file of files){
  const relative='subtrees/'+file;
  const markdown=documents.get(file);
  await record('保存完整功能子树 '+relative,await api('/api/subtree-file',{path:relative,markdown,reason:'保存已核对的医生功能需求与角色条件，保留版本备份'}));
}
for(let i=1;i<=16;i++){
  const root='DOC_S'+String(i).padStart(2,'0');
  const relative=`subtrees/doctor-${root}.md`;
  const current=await api('/api/subtree-file?path='+encodeURIComponent(relative));
  const result=await api('/api/subtree-file/fold',{treeId,mode:'attach',path:relative,foldRoot:root,markdown:current.markdown,reason:'接入医生阶段功能子树，保留其它阶段及业务关系'});
  if(result.movedNodeIds.length || !result.foldReceipt.unchangedSiblings || !result.foldReceipt.unchangedGraphState)throw new Error(`意外迁移阶段：${root}`);
  await record('接入医生阶段 '+root,result);
  await record('同步医生阶段完成状态 '+root,await api('/api/tree/node-patch',{treeId,nodeId:root,fields:{Completion:'已完成'},reason:'阶段需求内容已保存并关联子树'}));
}
const final=await api('/api/tree?tree='+treeId);
const finalIds=[...final.markdown.split(/^# GraphState/m)[0].matchAll(/^## (\S+) -/gm)].map(m=>m[1]);
if(JSON.stringify(finalIds)!==JSON.stringify(originalIds) || final.markdown.match(/^# Edges[^]*$/m)?.[0]!==originalEdges || final.markdown.match(/^# GraphState[^]*?(?=^# Edges)/m)?.[0]!==originalState)throw new Error('主干/业务关系/焦点变化，不能报告完成');
console.log(JSON.stringify({ok:true,files:files.length,stages:16,receipts:receipts.length,changes:receipts.reduce((n,r)=>n+r.changes.length,0)}));
