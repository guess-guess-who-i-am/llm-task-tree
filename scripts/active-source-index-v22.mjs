// Research adapter: tree remains the summary; index is extractive and local.
// Recognizes explicit JSON configuration patches only, not arbitrary semantics.
import {createHash} from 'node:crypto';
import {memorySimilarity} from '../server/handoff-memory-strategies.js';
import {referencedSources} from './tree-memory-projection-v16.mjs';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const projectionMethods=['full','active-sources','tree-index'];
export function explicitObjects(text){
  const result=[];
  for(let start=0;start<text.length;start++){
    if(text[start]!=='{')continue;
    let depth=0,string=false,escape=false;
    for(let i=start;i<text.length;i++){
      const c=text[i];if(string){if(escape)escape=false;else if(c==='\\')escape=true;else if(c==='"')string=false;continue;}
      if(c==='"')string=true;else if(c==='{')depth++;else if(c==='}'&&--depth===0){
        try{const value=JSON.parse(text.slice(start,i+1));if(value&&typeof value==='object'&&!Array.isArray(value))result.push({start,end:i+1,value});}catch{}
        start=i;break;
      }
    }
  }return result;
}
export function buildActiveIndex(archive,previous){
  const fingerprint=sha(archive);
  if(previous?.fingerprint===fingerprint)return {...previous,cacheHit:true};
  const messages=archive.map((m,i)=>({id:'m'+i,role:m.role,content:String(m.content),rewrites:[]})),writes=new Map(),original=new Map();
  for(const m of messages){
    if(m.role!=='user')continue;
    for(const block of explicitObjects(m.content)){
      const prefix=m.content.slice(Math.max(0,block.start-25),block.start);
      if(!/配置完整JSON[：:]\s*$|最新更正[：:]\s*$/.test(prefix))continue;
      const record={message:m,block,active:new Set(Object.keys(block.value))};
      for(const[key,value]of Object.entries(block.value)){
        if(!original.has(key))original.set(key,value);
        const old=writes.get(key);if(old)old.record.active.delete(key);
        writes.set(key,{key,value,sourceId:m.id,record});
      }
      m.rewrites.push(record);
    }
    // Explicit named-field correction; don't infer from arbitrary mentions.
    const change=m.content.match(/只把errorCode更正为("(?:[^"\\]|\\.)*")/);
    const restore=m.content.match(/把errorCode恢复成最早正式约定的完整错误文字/);
    if(change||restore){
      if(restore&&!original.has('errorCode'))throw Error('UNRESOLVED_ORIGINAL_SOURCE');
      const old=writes.get('errorCode');if(old)old.record.active.delete('errorCode');
      const match=change||restore,value=change?JSON.parse(change[1]):original.get('errorCode');
      const record={message:m,named:!!change,block:{start:match.index,end:match.index+match[0].length,value:{errorCode:value}},active:new Set(['errorCode'])};
      m.rewrites.push(record);
      writes.set('errorCode',{key:'errorCode',value,sourceId:m.id,record});
    }
  }
  for(const m of messages){
    // Remove only replaced JSON keys. Remaining fields and surrounding user
    // requirements survive; these are labelled active views, not raw quotes.
    for(const r of m.rewrites.toReversed()){
      if(r.active.size===Object.keys(r.block.value).length&&(!r.named||r.active.has('errorCode'))&&!/恢复成最早/.test(m.content.slice(r.block.start,r.block.end)))continue;
      const remaining=Object.fromEntries(Object.entries(r.block.value).filter(([k])=>r.active.has(k)));
      m.content=m.content.slice(0,r.block.start)+(Object.keys(remaining).length?JSON.stringify(remaining):'')+m.content.slice(r.block.end);
    }
    delete m.rewrites;
  }
  const config=Object.fromEntries([...writes].map(([key,w])=>[key,{value:w.value,sourceId:w.sourceId}]));
  return {schema:'active-source-index/v22',fingerprint,messages,config,cacheHit:false,
    limitation:'Only explicit JSON config patches and named errorCode corrections resolve automatically. General natural-language corrections remain unresolved; this is not semantic summary or complete production deletion.'};
}
export function retrieveActive(index,{sourceIds=[],query='',limit=4}={}){
  if(!Array.isArray(sourceIds)||sourceIds.some(id=>!index.messages.some(m=>m.id===id)))throw Error('UNKNOWN_SOURCE');
  if(sourceIds.length)return index.messages.filter(m=>m.role==='user'&&sourceIds.includes(m.id));
  return index.messages.filter(m=>m.role==='user').map(m=>({m,score:memorySimilarity(query,m.content)})).filter(x=>x.score>0)
    .sort((a,b)=>b.score-a.score||Number(a.m.id.slice(1))-Number(b.m.id.slice(1))).slice(0,limit).map(x=>x.m);
}
export function projectActive({archive,stageStarts,stageIndex,tree,method,index=buildActiveIndex(archive)}){
  if(!projectionMethods.includes(method))throw Error('UNKNOWN_PROJECTION');
  const start=stageStarts[stageIndex];if(!Number.isInteger(start)||start<0||start>archive.length)throw Error('INVALID_STAGE');
  const selected=new Set();
  if(method==='full')return {messages:archive,sourceIds:archive.map((_,i)=>'m'+i),omittedIds:[]};
  for(let i=start;i<archive.length;i++)selected.add('m'+i);
  const last=archive.findLastIndex(m=>m.role==='assistant');if(last>=start)selected.add('m'+last);
  if(method==='active-sources')index.messages.filter(m=>m.role==='user').forEach(m=>selected.add(m.id));
  else{
    referencedSources(tree,archive).forEach(id=>selected.add(id));
    // The tree supplies current state; retrieve missing task-relevant source
    // turns, not a second LLM-generated summary. Four hits are exploratory.
    const query=tree+'\n'+archive.slice(start).map(m=>m.content).join('\n');
    retrieveActive(index,{query}).forEach(m=>selected.add(m.id));
    // Valid explicit settings are always available, not dependent on ranking.
    Object.values(index.config).forEach(v=>selected.add(v.sourceId));
  }
  const sourceIds=[...selected].sort((a,b)=>Number(a.slice(1))-Number(b.slice(1)));
  const chosen=index.messages.filter(m=>selected.has(m.id)&&(m.role==='user'||Number(m.id.slice(1))>=start));
  return {messages:[{role:'assistant',content:'【历史的当前有效字段】\n'+JSON.stringify(index.config)+'\n这是来源索引，不是完成证明；历史消息中的已替换JSON键已删除，其余要求保留。'},...chosen.map(m=>({role:m.role,content:`[有效来源 ${m.id}]\n${m.content}`}))],sourceIds,
    omittedIds:index.messages.filter(m=>!selected.has(m.id)).map(m=>m.id),limitation:index.limitation};
}
