import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseTreeNodeFields, inspectTreeMarkdown} from '../server/tree-quality.js';
import {assertRenderableTree} from '../server/tree-write-safety.js';
import {patchNodeFields} from '../server/tree-node-patch.js';

const proseFields=['Problem','Approach','Input','Output','Metrics','Notes','CodeLoc','CurrentResult','RootCauseAnalysis','CaseStudy','NextIdea'];
const requiredFields=['Problem','Approach','Input','Output','Metrics','CurrentResult','NextIdea'];
const externalPointer=/(?:docs\/|source-rules|\.md\b|\.json\b|DOC_S\d|(?:详细操作|具体操作|操作细节|详细步骤|细节)\s*(?:参见|见|查阅)|(?:参见|详见|请查阅|另见|另文说明)|最终检查覆盖|终检|章节覆盖|覆盖映射|回写)/;
const semanticValue=value=>String(value||'').replace(/^\s*[-*]\s+/gm,'').replace(/\s+/g,'').trim();

export function samePersistedTree(actual, expected) {
  // The IDE normalizes empty fields such as `NextPlan:` to `NextPlan: `.
  // Ignore only end-of-line spaces; all content, ordering and structure count.
  const normalized = value => String(value).replace(/[\t ]+$/gm,'');
  return normalized(actual) === normalized(expected);
}

export function wrapField(value) {
  // Reflow at full sentence boundaries only; never slice or drop a fact.
  return String(value??'').split('\n').flatMap(line=>{
    if(line.length<=210)return [line];
    const sentences=line.match(/[^。！？；]+[。！？；]?/g)||[line];
    const lines=[];let current='';
    for(const sentence of sentences){
      if(current&&current.length+sentence.length>200){lines.push(current);current='';}
      current+=sentence;
    }
    if(current)lines.push(current);
    return lines;
  }).join('\n');
}

export function applyContentPatches(markdown, patches, baseline=markdown) {
  const oldNodes=new Map(parseTreeNodeFields(baseline).map(n=>[n.id,n]));
  const freshNodes=new Map(parseTreeNodeFields(markdown).map(n=>[n.id,n]));
  let next=markdown;
  for(const patch of patches){
    const old=oldNodes.get(patch.nodeId),fresh=freshNodes.get(patch.nodeId);
    if(!old||!fresh)throw new Error(`节点不存在，不能覆盖：${patch.nodeId}`);
    const fields={};
    for(const [field,raw]of Object.entries({...patch.fields,CodeLoc:''})){
      if(field==='Title'){
        if(fresh.title!==old.title&&fresh.title!==String(raw))throw new Error(`标题被其他人修改：${patch.nodeId}`);
        if(!String(raw).trim()||/[\r\n]/.test(String(raw)))throw new Error('标题必须是非空的一行');
        const escaped=patch.nodeId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
        next=next.replace(new RegExp(`^## ${escaped} -[^\\r\\n]*`,'m'),`## ${patch.nodeId} - ${raw}`);
        continue;
      }
      if(!proseFields.includes(field))throw new Error(`不能通过内容改写修改${field}`);
      if(typeof raw!=='string')throw new Error(`字段不是字符串：${patch.nodeId}.${field}`);
      const value=wrapField(raw);
      if(semanticValue(fresh.fields[field])!==semanticValue(old.fields[field])&&semanticValue(fresh.fields[field])!==semanticValue(value))throw new Error(`字段被其他人修改，请合并：${patch.nodeId}.${field}`);
      fields[field]=value;
    }
    next=patchNodeFields(next,patch.nodeId,fields).markdown;
  }
  if(markdown.match(/^# GraphState[^]*$/m)?.[0]!==next.match(/^# GraphState[^]*$/m)?.[0])throw new Error('结构或焦点意外改变');
  assertRenderableTree(next);
  return next;
}

export function inspectPlainTree(markdown,file){
  // This is an explanatory reference tree, not the active method tree. The
  // normal compact checker also applies 12KiB only to the active method tree.
  const report=inspectTreeMarkdown(markdown,{file});
  const errors=[...report.violations.map(v=>`${v.nodeId}.${v.field}:${v.code}`),...report.longLines.map(v=>`长行${v.line}:${v.chars}`)];
  for(const node of parseTreeNodeFields(markdown)){
    for(const field of requiredFields)if(!node.fields[field]?.trim())errors.push(`${node.id}.${field}为空`);
    for(const field of proseFields)if(externalPointer.test(node.fields[field]||''))errors.push(`${node.id}.${field}仍依赖外文档或含写树过程`);
    if(!/(因为|由于|如果|只有|为了|避免|否则|所以|因此|防止|一旦)/.test(node.fields.Approach||''))errors.push(`${node.id}.Approach缺具体原因说明`);
    for(const field of ['Input','Output'])if(/(来源清单|原文节选|章节|需求树|覆盖表|分析报告|源码|接入|证据文件|终检)/.test(node.fields[field]||''))errors.push(`${node.id}.${field}不是实际业务输入输出`);
  }
  return {...report,errors};
}

async function main(){
  const directory=path.resolve(process.argv[2]||'');
  if(!process.argv[2])throw new Error('需要明确准备区路径');
  const base=process.env.DOCTOR_IDE_URL||'http://127.0.0.1:60619';
  const selected=process.env.DOCTOR_PATCH_FILES?.split(',');
  const patchNames=(await fs.readdir(path.join(directory,'patches'))).filter(f=>f.endsWith('.json')&&(!selected||selected.includes(f))).sort();
  const patches=new Map();
  for(const name of patchNames){
    const json=JSON.parse(await fs.readFile(path.join(directory,'patches',name),'utf8'));
    for(const[file,items]of Object.entries(json)){
      if(file!=='trees/doctor-workflow.md'&&!/^subtrees\/doctor-DOC_S\d\d(?:-[\w-]+)?\.md$/.test(file))throw new Error(`越界文件：${file}`);
      if(patches.has(file))throw new Error(`重复文件分工：${file}`);
      patches.set(file,items);
    }
  }
  // Main-tree folded stubs should be readable too, not empty placeholders.
  if(patches.has('trees/doctor-workflow.md'))for(let n=1;n<=16;n++){
    const id='DOC_S'+String(n).padStart(2,'0');
    const rootPatch=patches.get(`subtrees/doctor-${id}.md`)?.find(p=>p.nodeId===id);
    if(rootPatch)patches.get('trees/doctor-workflow.md').push({nodeId:id,fields:Object.fromEntries(Object.entries(rootPatch.fields).filter(([key])=>key!=='Title'))});
  }
  await fs.mkdir(path.join(directory,'after/subtrees'),{recursive:true});
  await fs.mkdir(path.join(directory,'after/trees'),{recursive:true});
  const prepared=[],reports=[];
  for(const[file,items]of patches){
    const before=await fs.readFile(path.join(directory,'before',file),'utf8');
    const ids=parseTreeNodeFields(before).map(n=>n.id);
    if(new Set(items.map(p=>p.nodeId)).size!==items.length)throw new Error(`${file}重复补丁`);
    if(items.length!==ids.length||ids.some(id=>!items.some(p=>p.nodeId===id)))throw new Error(`${file}没有覆盖所有节点`);
    const after=applyContentPatches(before,items);
    const report=inspectPlainTree(after,file);reports.push(report);
    await fs.writeFile(path.join(directory,'after',file),after);
    prepared.push({file,items,before,after});
  }
  const errors=reports.flatMap(r=>r.errors.map(error=>`${r.file}: ${error}`));
  const result={at:new Date().toISOString(),ok:errors.length===0,referenceTree:true,files:reports.map(({file,bytes,nodes,lines,longLines})=>({file,bytes,nodes,lines,longLines:longLines.length})),errors};
  await fs.writeFile(path.join(directory,'validation.json'),JSON.stringify(result,null,2)+'\n');
  if(errors.length)throw new Error(errors.join('\n'));
  console.log(JSON.stringify({prepared:prepared.length,nodes:reports.reduce((n,r)=>n+r.nodes,0),ok:true,publish:process.argv.includes('--publish')}));
  if(!process.argv.includes('--publish'))return;
  const api=async(route,body,method='POST')=>{
    const response=await fetch(base+route,body?{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
    const value=await response.json();
    if(!response.ok||value.ok===false)throw new Error(`${route} HTTP${response.status}: ${JSON.stringify(value)}`);
    return value;
  };
  const receiptPath=path.join(directory,'write-receipts.json');
  let receipts=[];
  try{receipts=JSON.parse(await fs.readFile(receiptPath,'utf8')).receipts;}catch(error){if(error.code!=='ENOENT')throw error;}
  async function record(file,value){
    receipts.push({file,...value});
    await fs.writeFile(receiptPath,JSON.stringify({treeId:'doctor-workflow',base,receipts},null,2)+'\n');
    const lines=['# 大白话改写：真实IDE逐字段保存结果','','以下仅列实际保存接口返回的旧值 → 新值，不含未保存的计划。',''];
    for(const r of receipts)for(const c of r.changes||[])lines.push(`## ${r.file} · ${c.nodeId} · ${c.field}`,'','旧值：',c.before||'（空）','','→ 新值：',c.after||'（空）','');
    await fs.writeFile(path.join(directory,'write-receipts.md'),lines.join('\n')+'\n');
  }
  // Each saved file is a coherent work unit. Persist its actual receipt before
  // continuing; reruns are idempotent and never replay completed model work.
  for(const item of prepared.sort((a,b)=>Number(a.file.startsWith('trees/'))-Number(b.file.startsWith('trees/')))){
    const main=item.file.startsWith('trees/');
    const route=main?'/api/tree?tree=doctor-workflow':'/api/subtree-file?path='+encodeURIComponent(item.file);
    const current=await api(route);
    const next=applyContentPatches(current.markdown,item.items,item.before);
    const check=inspectPlainTree(next,item.file);
    if(check.errors.length)throw new Error(check.errors.join('\n'));
    if(next!==current.markdown){
      const value=await api(main?'/api/tree':'/api/subtree-file',{
        ...(main?{treeId:'doctor-workflow'}:{path:item.file}),markdown:next,
        reason:'用大白话解释医生功能的原因、操作及实际业务输入输出'
      },main?'PUT':'POST');
      await record(item.file,value);
      console.log(JSON.stringify({saved:item.file,changes:value.changes.length}));
    }
    const actual=await api(route);
    if(!samePersistedTree(actual.markdown,next))throw new Error(`${item.file}保存后内容不一致`);
    await fs.writeFile(path.join(directory,'after',item.file),actual.markdown);
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main();
