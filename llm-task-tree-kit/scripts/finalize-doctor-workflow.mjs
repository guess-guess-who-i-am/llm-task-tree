import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {parseTreeNodeFields} from '../server/tree-quality.js';
import {applyContentPatches, inspectPlainTree, samePersistedTree} from './rewrite-doctor-workflow.mjs';

const directory=path.resolve(process.argv[2]||'');
if(!process.argv[2])throw new Error('需要明确准备区路径');
const base=process.env.DOCTOR_IDE_URL||'http://127.0.0.1:60619';
const publish=process.argv.includes('--publish');
const audits=[];
for(const name of ['audit-accessibility.json','audit-forms.json','audit-later.json']){
  audits.push(...JSON.parse(await fs.readFile(path.join(directory,name),'utf8')));
}
const fixes=new Map();
for(const fix of audits){
  if(!/^subtrees\/doctor-DOC_S\d\d(?:-[\w-]+)?\.md$/.test(fix.file))throw new Error('修正越界');
  const items=fixes.get(fix.file)||[];
  let patch=items.find(item=>item.nodeId===fix.nodeId);
  if(!patch){patch={nodeId:fix.nodeId,fields:{}};items.push(patch);}
  if(patch.fields[fix.field])throw new Error('重复修正字段');
  patch.fields[fix.field]=fix.replacement;
  fixes.set(fix.file,items);
}
const api=async(route,body)=>{
  const response=await fetch(base+route,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
  const value=await response.json();
  if(!response.ok||value.ok===false)throw new Error(`${route} HTTP${response.status}: ${JSON.stringify(value)}`);
  return value;
};
const receipts=[];
const receiptPath=path.join(directory,'audit-write-receipts.json');
try{receipts.push(...JSON.parse(await fs.readFile(receiptPath,'utf8')).receipts);}catch(error){if(error.code!=='ENOENT')throw error;}
for(const [file,items]of fixes){
  const route='/api/subtree-file?path='+encodeURIComponent(file);
  const baseline=await fs.readFile(path.join(directory,'after',file),'utf8');
  const current=await api(route);
  const next=applyContentPatches(current.markdown,items,baseline);
  const check=inspectPlainTree(next,file);
  if(check.errors.length)throw new Error(check.errors.join('\n'));
  if(!publish)continue;
  if(!samePersistedTree(current.markdown,next)){
    const value=await api('/api/subtree-file',{path:file,markdown:next,reason:'修正医生流程大白话说明中的默认值、权限对象与未验证边界'});
    receipts.push({file,...value});
    await fs.writeFile(receiptPath,JSON.stringify({treeId:'doctor-workflow',receipts},null,2)+'\n');
  }
  const actual=await api(route);
  if(!samePersistedTree(actual.markdown,next))throw new Error(`${file}保存后内容不一致`);
  await fs.writeFile(path.join(directory,'after',file),actual.markdown);
  for(const name of await fs.readdir(path.join(directory,'patches'))){
    if(!name.endsWith('.json'))continue;
    const patchPath=path.join(directory,'patches',name);
    const document=JSON.parse(await fs.readFile(patchPath,'utf8'));
    if(!document[file])continue;
    for(const item of items){
      const original=document[file].find(p=>p.nodeId===item.nodeId);
      if(!original)throw new Error(`准备区缺少${item.nodeId}`);
      Object.assign(original.fields,item.fields);
    }
    await fs.writeFile(patchPath,JSON.stringify(document,null,2)+'\n');
  }
  console.log(JSON.stringify({saved:file,fields:items.reduce((n,item)=>n+Object.keys(item.fields).length,0)}));
}
if(!publish){console.log(JSON.stringify({dryRun:true,fixes:audits.length,files:fixes.size}));process.exit(0);}

// Re-read every delivered file. Verify structure and quality against the
// original tree; documentation bytes may grow by the user's explicit choice.
const validation=JSON.parse(await fs.readFile(path.join(directory,'validation.json'),'utf8'));
const reports=[],unique=new Set();let instances=0;
const protectedFields=['Position','Size','Completion','SelectedSkills','Folded','SubtreeFile'];
for(const {file}of validation.files){
  const route=file.startsWith('trees/')?'/api/tree?tree=doctor-workflow':'/api/subtree-file?path='+encodeURIComponent(file);
  const current=await api(route);
  const expected=await fs.readFile(path.join(directory,'after',file),'utf8');
  if(!samePersistedTree(current.markdown,expected))throw new Error(`${file}出现未合并改动`);
  const before=await fs.readFile(path.join(directory,'before',file),'utf8');
  const oldNodes=parseTreeNodeFields(before),newNodes=parseTreeNodeFields(current.markdown);
  assert.deepEqual(newNodes.map(n=>n.id),oldNodes.map(n=>n.id),`${file}节点结构改变`);
  assert.ok(samePersistedTree(current.markdown.match(/^# GraphState[^]*$/m)?.[0]?.trimEnd()||'',before.match(/^# GraphState[^]*$/m)?.[0]?.trimEnd()||''),`${file}焦点或边改变`);
  for(let index=0;index<oldNodes.length;index++)for(const field of protectedFields){
    assert.equal((newNodes[index].fields[field]||'').trim(),(oldNodes[index].fields[field]||'').trim(),`${file}.${newNodes[index].id}.${field}改变`);
  }
  newNodes.forEach(node=>unique.add(node.id));instances+=newNodes.length;
  const report=inspectPlainTree(current.markdown,file);
  if(report.errors.length)throw new Error(report.errors.join('\n'));
  reports.push({file,bytes:report.bytes,nodes:report.nodes,lines:report.lines,longLines:report.longLines.length});
  await fs.writeFile(path.join(directory,'after',file),current.markdown);
}
const sourceDirectory=path.join(directory,'before/docs/doctor-workflow');
const manifest=JSON.parse(await fs.readFile(path.join(sourceDirectory,'source-manifest.json'),'utf8'));
const coverage=[];
for(const name of await fs.readdir(path.join(sourceDirectory,'parts'))){
  if(name.endsWith('.coverage.json'))coverage.push(...JSON.parse(await fs.readFile(path.join(sourceDirectory,'parts',name),'utf8')));
}
const mapped=new Set(coverage.map(entry=>String(entry.source)));
for(const section of manifest.sections)assert.ok(mapped.has(section.id),`功能未映射：${section.id}`);
for(const entry of coverage)for(const id of entry.nodeIds)assert.ok(unique.has(id),`覆盖映射节点不存在：${id}`);
const result={at:new Date().toISOString(),ok:true,referenceTree:true,uniqueNodes:unique.size,nodeInstances:instances,files:reports,auditFixes:audits.length,auditFiles:fixes.size,structurePreserved:true,externalPointers:0,sourceSections:manifest.sections.length,mappedSections:manifest.sections.filter(section=>mapped.has(section.id)).length,supplementarySections:[...mapped].filter(id=>!manifest.sections.some(section=>section.id===id)),coverageRows:coverage.length,errors:[]};
await fs.writeFile(path.join(directory,'final-validation.json'),JSON.stringify(result,null,2)+'\n');
const allReceipts=[...JSON.parse(await fs.readFile(path.join(directory,'write-receipts.json'),'utf8')).receipts,...receipts];
const lines=['# 医生流程树：实际保存的逐字段改动','','仅包含IDE保存接口返回的实际旧值 → 新值。功能说明已直接写在节点中，不需要阅读此审计记录。',''];
for(const receipt of allReceipts)for(const change of receipt.changes||[])lines.push(`## ${receipt.file} · ${change.nodeId} · ${change.field}`,'','旧值：',change.before||'（空）','','→ 新值：',change.after||'（空）','');
await fs.writeFile(path.join(directory,'write-receipts.md'),lines.join('\n')+'\n');
console.log(JSON.stringify({ok:true,uniqueNodes:unique.size,nodeInstances:instances,files:reports.length,auditFixes:audits.length}));
