import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const project=process.cwd();
const config=JSON.parse(await fs.readFile('llm-task-tree/task-tree.config.json','utf8'));
const kit=config.sharedKitDir||project;
const {parseTreeNodeFields,inspectTreeMarkdown}=await import(pathToFileURL(path.join(kit,'server/tree-quality.js')));
const {assertRenderableTree}=await import(pathToFileURL(path.join(kit,'server/tree-write-safety.js')));
const manifest=JSON.parse(await fs.readFile('docs/doctor-workflow/source-manifest.json','utf8'));
const source=await fs.readFile(manifest.sourcePath,'utf8');
const supplementarySections=new Set([...source.matchAll(/^## (28|29)\. /gm)].map(match=>match[1]));
const errors=[],files=[],allNodes=new Map(),seen=new Set(),receipts=[];
async function visit(file,foldRoot) {
  if(seen.has(file)){errors.push(`重复或循环子树引用：${file}`);return;}
  seen.add(file);
  let text;
  try{text=await fs.readFile(file,'utf8');}catch(error){errors.push(`子树不可读：${file} (${error.code})`);return;}
  const nodes=parseTreeNodeFields(text);
  try{assertRenderableTree(text);}catch(error){errors.push(`${file}: ${error.message}`);}
  if(!nodes.length)errors.push(`空树：${file}`);
  if(foldRoot&&!nodes.some(n=>n.id===foldRoot))errors.push(`折叠根${foldRoot}不在${file}`);
  const inspected=inspectTreeMarkdown(text,{file,maxBytes:12*1024});
  for(const v of inspected.violations)errors.push(`${file} ${v.nodeId||''}.${v.field||''} ${v.code}: ${v.message}`);
  const nodeIds=new Set(nodes.map(n=>n.id));
  const edgeText=text.split(/^# Edges\s*$/m)[1]||'';
  const edges=[];
  for(const chunk of edgeText.split(/^## /m).slice(1)) {
    const id=chunk.match(/^(\S+)/)?.[1];
    const endpoints=chunk.match(/^- Endpoints:[^\S\r\n]*([^\r\n]*)$/m)?.[1].split(',').map(x=>x.trim())||[];
    if(!/^E[A-Za-z0-9_-]*$/.test(id))errors.push(`无法可靠保存的边ID：${file} ${id}`);
    if(endpoints.length!==2||new Set(endpoints).size!==2||endpoints.some(id=>!nodeIds.has(id)))errors.push(`无效边端点：${file} ${id}`);
    edges.push(endpoints);
  }
  const start=foldRoot||'DOC_ROOT',reachable=new Set([start]);
  for(let changed=true;changed;){changed=false;for(const ends of edges)if(ends.some(id=>reachable.has(id)))for(const id of ends)if(!reachable.has(id)){reachable.add(id);changed=true;}}
  for(const node of nodes) {
    if(!reachable.has(node.id))errors.push(`脱离主干的节点：${file} ${node.id}`);
    const owners=allNodes.get(node.id)||[];owners.push({file,folded:node.fields.SubtreeFile?.trim()||''});allNodes.set(node.id,owners);
    if(node.id!==foldRoot&&node.id!=='DOC_ROOT'&&!node.fields.SubtreeFile?.trim())for(const key of ['Problem','Approach','Input','Output','Metrics','Notes','CurrentResult'])if(!node.fields[key]?.trim())errors.push(`功能缺字段：${node.id}.${key}`);
    const child=node.fields.SubtreeFile?.trim();
    if(child){if(!child.startsWith('subtrees/')||child.includes('..'))errors.push(`异常子树路径：${node.id} ${child}`);else await visit(child,node.id);}
  }
  files.push({path:file,bytes:Buffer.byteLength(text),nodes:nodes.length,edges:edges.length});
}
await visit('trees/doctor-workflow.md');
for(const[id,owners]of allNodes)if(owners.length>1)for(const owner of owners) {
  if(owners.some(other=>other!==owner&&(owner.folded===other.file||other.folded===owner.file)))continue;
  errors.push(`跨子树重复ID：${id} ${owners.map(o=>o.file).join('、')}`);break;
}
const mapped=new Set(),mappedSupplementary=new Set(),missingAssignments=[];
for(const phase of manifest.phases) {
  const file=`docs/doctor-workflow/parts/${phase.id}.coverage.json`;
  let coverage;
  try{coverage=JSON.parse(await fs.readFile(file,'utf8'));}catch(e){errors.push(`覆盖表不可读：${file} (${e.code||e.message})`);continue;}
  if(!Array.isArray(coverage)){errors.push(`覆盖表不是数组：${file}`);continue;}
  const expected=manifest.sections.filter(s=>s.stages.includes(phase.n));
  for(const section of expected)if(!coverage.some(c=>String(c.source)===section.id&&c.nodeIds?.length))missingAssignments.push(`${phase.id}:${section.id}`);
  for(const entry of coverage) {
    const isFunction=manifest.sections.some(s=>s.id===String(entry.source));
    if(!isFunction&&!supplementarySections.has(String(entry.source)))errors.push(`映射了不存在来源：${file} ${entry.source}`);
    if(!Array.isArray(entry.nodeIds)||!entry.nodeIds.length){errors.push(`来源没有实际节点：${file} ${entry.source}`);continue;}
    for(const id of entry.nodeIds)if(!allNodes.has(id))errors.push(`覆盖映射节点未接入：${file} ${entry.source} -> ${id}`);
    if(isFunction)mapped.add(String(entry.source));else if(supplementarySections.has(String(entry.source)))mappedSupplementary.add(String(entry.source));
  }
}
if(missingAssignments.length)errors.push(`缺少阶段来源映射：${missingAssignments.join('、')}`);
const missing=manifest.sections.filter(s=>!mapped.has(s.id));
if(missing.length)errors.push(`原文功能缺失映射：${missing.map(s=>s.id).join('、')}`);
const registry=JSON.parse(await fs.readFile('task-trees.json','utf8'));
if(!registry.trees.some(t=>t.id==='doctor-workflow'&&t.path==='trees/doctor-workflow.md'))errors.push('独立树未登记');
if(registry.activeMethod!=='method')errors.push('原活动方法树被改变');
const result={at:new Date().toISOString(),ok:errors.length===0,sourceSections:manifest.sections.length,mappedSections:mapped.size,supplementarySections:[...mappedSupplementary],files,uniqueNodes:allNodes.size,errors,limits:'章节映射和结构检查不能代替需求语义审计；原文实测标记不代表本次系统实测。'};
await fs.writeFile('docs/doctor-workflow/structural-verification.json',JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
process.exitCode=result.ok?0:1;
