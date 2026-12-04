import {open,lstat} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

// These are explicit citations in the selected tree, never a project-wide scan.
export function readingReferencePaths(source){
 const found=new Set();
 for(const value of Object.values(source.fields)){
  for(const match of value.matchAll(/(?:\.{1,2}\/)?[A-Za-z0-9_.-]+\/(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+\.(?:md|json|txt|csv)\b/gu)){
   const at=match.index,previous=value.slice(Math.max(0,at-3),at);
   if(previous.includes('://')||value[at-1]==='/')continue;
   found.add(match[0].replace(/^\.\//,''));
  }
  for(const match of value.matchAll(/(?:`([^`\n]+)`|\]\(([^)\n]+)\))/g)){
   const file=(match[1]||match[2]).split('#')[0];
   if(/\.(?:md|json|txt|csv)$/.test(file))found.add(file.replace(/^\.\//,''));
  }
 }
 return [...found];
}
function permitted(file){
 return !path.isAbsolute(file)&&!file.includes('\\')&&!file.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')||/^(?:node_modules|versions|备用)$/i.test(p))
  &&!/(?:credentials?|secrets?|private[-_]?key|api[-_]?keys?|tokens?|oauth|auth|config|settings|mcp)(?:[._-]|$)/i.test(path.basename(file))
  &&!/^(?:subtrees|scripts)\//.test(file);
}
export async function inspectReadingReference(root,file){
 if(!permitted(file))return {path:file,status:'unread',reason:'非资料路径，未读取'};
 try{
  let cursor=path.resolve(root),info;
  for(const component of file.split('/')){
   cursor=path.join(cursor,component);info=await lstat(cursor,{bigint:true});
   if(info.isSymbolicLink())return {path:file,status:'unread',reason:'符号链接，未读取'};
  }
  if(!info.isFile())return {path:file,status:'unread',reason:'不是普通资料文件'};
  return {path:file,status:'available',stamp:`${info.size}:${info.mtimeNs}:${info.ctimeNs}`,bytes:Number(info.size)};
 }catch(error){return {path:file,status:'unread',reason:error.code==='ENOENT'?'引用文件不存在':`引用文件不可读（${error.code||'IO'}）`};}
}
export async function attachReadingReferences(root,sources){
 const files=[...new Set(sources.flatMap(readingReferencePaths))],states=new Map();
 for(let i=0;i<files.length;i+=8)for(const state of await Promise.all(files.slice(i,i+8).map(file=>inspectReadingReference(root,file))))states.set(state.path,state);
 for(const source of sources)source.references=readingReferencePaths(source).map(file=>states.get(file));
}
const relationKey=relation=>JSON.stringify(relation);
function orderedSources(sources,preferred){
 const rank=new Map(),byRelation=new Map();
 for(const source of sources)for(const relation of source.relations){
  const key=relationKey(relation);if(!byRelation.has(key))byRelation.set(key,[]);byRelation.get(key).push(source.key);
 }
 for(const key of preferred)rank.set(key,0);
 // Parent/detail and adjacent concepts are useful before remote branches.
 for(let depth=0;depth<2;depth++)for(const source of sources.filter(s=>rank.get(s.key)===depth))for(const relation of source.relations)for(const key of byRelation.get(relationKey(relation))||[])if(!rank.has(key))rank.set(key,depth+1);
 return [...sources].sort((a,b)=>(rank.get(a.key)??3)-(rank.get(b.key)??3));
}
export const READING_CONTEXT_LIMIT=180000;
export async function buildReadingContext({projectRoot,tree,sources,chapters,targetIds=[],preferredKeys=[],outline,library}){
 const inlineLimit=library?24000:READING_CONTEXT_LIMIT;
 const ordered=orderedSources(sources,preferredKeys),relations=[...new Map(sources.flatMap(s=>s.relations).map(r=>[relationKey(r),r])).values()];
 const payload={...(outline?{outline}:{}),tree:{id:tree.id,title:tree.title},targetIds,
  goal:ordered.find(s=>s.nodeId==='ROOT')?.key,
  structure:chapters.map(({id,title,dependsOn})=>({id,title,dependsOn})),
  chapters:chapters.map(({id,title,markdown,dependsOn})=>{const previewSize=library?Math.min(targetIds.includes(id)?1800:600,Math.floor(6000/Math.max(1,chapters.length))+(targetIds.includes(id)?1000:0)):3500;return {id,title,markdown:library?markdown.slice(0,previewSize):markdown,dependsOn,...(library&&markdown.length>previewSize?{partial:true,readKey:'chapter:'+id}:{})};}),
  sourceIndex:ordered.slice(0,library?200:undefined).map(({key,title,fields})=>({key,title,...(library?{readKey:'node:'+key,preview:Object.values(fields).join('\n').slice(0,96)}:{})})),sources:[],relations:[],evidence:[],
  ...(library?{library:{total:library.size,catalogTool:'reading_catalog',sourceIndexPartial:ordered.length>200}}:{}),
  coverage:{availableSources:sources.length,includedSources:0,omittedSources:[],omittedChapters:[],omittedRelations:0}};
 const evidence=new Map();
 for(const source of ordered)for(const ref of source.references||[]){
  if(!evidence.has(ref.path))evidence.set(ref.path,{...ref,sourceRefs:[]});evidence.get(ref.path).sourceRefs.push(source.key);
 }
 const entries=[...evidence.values()];
 payload.evidence=entries.map(entry=>({path:entry.path,sourceRefs:entry.sourceRefs,status:'unread',reason:entry.reason||'正文待按需读取',...(library&&entry.status==='available'?{readKey:'file:'+entry.path}:{})}));
 if(library){
  for(let i=0;i<entries.length;i+=6)await Promise.all(entries.slice(i,i+6).map(async entry=>{
   if(entry.status!=='available')return;const item=payload.evidence.find(e=>e.path===entry.path),preview=await library.describe('file:'+entry.path);
   if(preview.readable){item.preview=preview.preview;item.status='preview';item.reason='仅展开开头摘录，可搜索全文及分页读原文';}else item.reason=preview.error;
  }));
  // The paged catalogue retains every key even when an exceptionally wide
  // tree cannot put all its previews into the initial request.
  while(length()>inlineLimit-10000&&payload.sourceIndex.length>10)payload.sourceIndex.pop();
  payload.library.sourceIndexPartial=payload.sourceIndex.length<ordered.length;
  while(length()>inlineLimit-10000&&payload.evidence.length>10)payload.evidence.pop();
  payload.library.evidenceIndexPartial=payload.evidence.length<entries.length;
 }
 function length(){return JSON.stringify(payload).length;}
 // Never silently cut a field or JSON file in half. Reserve a small receipt
 // margin and report whole sources that cannot fit this request.
 for(const source of ordered){
  const {relations,references,...body}=source;
  if(library&&JSON.stringify(payload.sources).length+JSON.stringify(body).length>6000){payload.coverage.omittedSources.push(source.key);continue;}
  payload.sources.push(body);
  if(length()>inlineLimit-8000){payload.sources.pop();payload.coverage.omittedSources.push(source.key);}
 }
 payload.coverage.includedSources=payload.sources.length;
 if(length()>inlineLimit-4000){
  // An unusually long article keeps the target and its nearest sections;
  // the omitted chapter ids are explicit, not a claim that they do not exist.
  const wanted=new Set(targetIds);for(const id of targetIds){const i=chapters.findIndex(s=>s.id===id);for(const n of [i-1,i+1])if(chapters[n])wanted.add(chapters[n].id);}
  for(let i=payload.chapters.length-1;i>=0&&length()>inlineLimit-4000;i--)if(!wanted.has(payload.chapters[i].id)){payload.coverage.omittedChapters.unshift(payload.chapters[i].id);payload.chapters.splice(i,1);}
 }
 // Small structured definitions carry exact membership and rules; long prose
 // reports follow. This leaves the complete source index available either way.
 const sourceOrder=new Map(ordered.map((s,i)=>[s.key,i]));
 const evidenceOrder=entry=>Math.min(...entry.sourceRefs.map(key=>sourceOrder.get(key)));
 // Read compact structured rules before long narrative reports. Source
 // proximity breaks ties, so old narrative citations cannot consume all room
 // before a newly discovered exact definition is read.
 for(const entry of [...entries].sort((a,b)=>Number(!a.path.endsWith('.json'))-Number(!b.path.endsWith('.json'))||a.bytes-b.bytes||evidenceOrder(a)-evidenceOrder(b))){
  const item=payload.evidence.find(e=>e.path===entry.path);if(!item)continue;
  if(entry.status!=='available')continue;
  if(entry.bytes>(library?4096:128*1024)){if(!library)item.reason='资料文件过大，正文未读取';continue;}
  if(entry.bytes>Math.max(0,inlineLimit-length()-4000))continue;
  let handle;
  try{
   // Recheck the full route immediately before opening; never follow links.
   const fresh=await inspectReadingReference(projectRoot,entry.path);if(fresh.status!=='available'||fresh.stamp!==entry.stamp){item.reason='引用文件已变化，未读取';continue;}
   handle=await open(path.join(projectRoot,entry.path),constants.O_RDONLY|constants.O_NOFOLLOW);
   const info=await handle.stat();if(!info.isFile()||info.size>128*1024){item.reason='资料文件已变化，未读取';continue;}
   const content=await handle.readFile('utf8');if(content.includes('\0')){item.reason='不是文本资料，未读取';continue;}
   item.content=content;item.status='read';delete item.reason;
   // A full body replaces the preview rather than billing it twice.
   const preview=item.preview;delete item.preview;
   item.contentHash=createHash('sha256').update(content).digest('hex');
   if(length()>inlineLimit-4000){delete item.content;delete item.contentHash;if(preview)item.preview=preview;item.status=item.preview?'preview':'unread';item.reason=library?'正文待按需读取':'超出本次资料预算，未读取';}
  }catch(error){item.reason=`引用文件不可读（${error.code||'IO'}）`;}finally{await handle?.close();}
 }
 for(const relation of relations){payload.relations.push(relation);if(length()>inlineLimit-4000){payload.relations.pop();payload.coverage.omittedRelations++;}}
 if(length()>inlineLimit)throw Object.assign(new Error('本次讲解目录超出预算，已有正文保留；请缩小资料范围'),{status:400});
 return payload;
}
