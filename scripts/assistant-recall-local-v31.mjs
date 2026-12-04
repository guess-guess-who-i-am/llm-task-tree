// Research adapter. BM25/RRF + source restoration, not a reproduction of an
// embedding or learned memory system. No model, evaluator, or network access.
import {sha,indexedArchive} from './assistant-recall-memory-v27.mjs';

const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
const stop=new Set(['的','了','是','在','和','与','我','你','他','它','我们','这个','那个','当前','之前','继续','请','按','把','先','再','然后','需要','可以','进行','完成','任务','方案','节点','第二','一种','一下','此前','the','a','to','and','of','is']);
export function terms(text,mode='words'){
 const s=String(text||'').normalize('NFKC').toLowerCase(),out=[];
 for(const part of segmenter.segment(s))if(part.isWordLike&&!stop.has(part.segment))out.push(part.segment);
 if(mode==='grams')for(const run of s.matchAll(/[\p{Script=Han}]+/gu)){
  const chars=[...run[0]];for(let i=0;i<chars.length-1;i++)out.push(chars[i]+chars[i+1]);
 }
 return out;
}
function scopeOf(m){return (m.treeId||'')+'\u0000'+(m.nodeId||'');}
export function buildLocalIndex(archive){
 const sources=indexedArchive(archive),episodes=[];
 for(const m of sources){
  let e=episodes.at(-1);
  if(!e||m.role==='user'||scopeOf(e.messages[0])!==scopeOf(m)){
   e={id:'e'+episodes.length,messages:[],scope:scopeOf(m)};episodes.push(e);
  }
  e.messages.push(m);
 }
 for(const e of episodes){e.text=e.messages.map(m=>m.content).join('\n');e.sourceIds=e.messages.map(m=>m.id);e.nodeId=e.messages[0].nodeId;e.treeId=e.messages[0].treeId;}
 const channels={};
 for(const mode of ['words','grams']){
  const df=new Map(),docs=episodes.map(e=>{const tokens=terms(e.text,mode),freq=new Map();for(const t of tokens)freq.set(t,(freq.get(t)||0)+1);for(const t of freq.keys())df.set(t,(df.get(t)||0)+1);return {freq,length:tokens.length};});
  channels[mode]={df,docs,average:docs.reduce((n,d)=>n+d.length,0)/Math.max(1,docs.length)};
 }
 return {version:sha(archive),sources,episodes,channels};
}
function bm25(index,query,mode,eligible){
 const {df,docs,average}=index.channels[mode],n=docs.length,qt=[...new Set(terms(query,mode))];
 return eligible.map(i=>{
  const d=docs[i];let score=0;
  for(const t of qt){const f=d.freq.get(t)||0;if(!f)continue;const idf=Math.log(1+(n-(df.get(t)||0)+0.5)/((df.get(t)||0)+0.5));score+=idf*(f*2.2)/(f+1.2*(0.25+0.75*d.length/Math.max(1,average)));}
  return {index:i,score};
 }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.index-b.index);
}
export function restoreSources(index,ids,{adjacent=false}={}){
 const map=new Map(index.sources.map(s=>[s.id,s])),wanted=new Set(ids);
 for(const id of wanted)if(!map.has(id))throw Error('UNKNOWN_MESSAGE_SOURCE: '+id);
 if(adjacent)for(const id of [...wanted]){
  const at=index.sources.findIndex(s=>s.id===id),scope=scopeOf(map.get(id));
  for(const i of [at-1,at+1])if(index.sources[i]&&scopeOf(index.sources[i])===scope)wanted.add(index.sources[i].id);
 }
 const sources=index.sources.filter(s=>wanted.has(s.id));
 return {sourceIds:sources.map(s=>s.id),sources,archiveHash:index.version,sourceHash:sha(sources),note:'完整历史原文按时间排序且按ID去重；历史助手不表示当前授权，最新用户更正与当前树优先。'};
}
export function retrieveLocal(index,{query='',sourceIds=[],nodeId,treeId,k=4,method='hybrid',acceptanceBack=true}={}){
 const start=performance.now();
 if(sourceIds.length)return {...restoreSources(index,sourceIds,{adjacent:true}),retrievalMs:performance.now()-start,modelCalls:0,billableTokens:0};
 if(!Number.isInteger(k)||k<1)throw Error('INVALID_K');
 if(!['bm25','hybrid','scene','full'].includes(method))throw Error('UNKNOWN_METHOD');
 const scoped=index.episodes.flatMap((e,i)=>(method==='full'||((!nodeId||!e.nodeId||e.nodeId===nodeId)&&(!treeId||!e.treeId||e.treeId===treeId)))?[i]:[]);
 let ranked;
 if(method==='full')ranked=scoped.map(index=>({index,score:1}));
 else{
  const lists=[bm25(index,query,'words',scoped)];if(method==='hybrid')lists.push(bm25(index,query,'grams',scoped));
  if(method==='scene'&&nodeId&&index.episodes.some(e=>e.nodeId===nodeId))ranked=scoped.filter(i=>index.episodes[i].nodeId===nodeId).map(index=>({index,score:1}));
  else if(lists.length===1)ranked=lists[0];
  else{const scores=new Map();for(const list of lists)list.forEach((x,r)=>scores.set(x.index,(scores.get(x.index)||0)+1/(60+r+1)));ranked=[...scores].map(([index,score])=>({index,score})).sort((a,b)=>b.score-a.score||a.index-b.index);}
 }
 const selected=method==='full'||method==='scene'&&nodeId&&index.episodes.some(e=>e.nodeId===nodeId)?ranked:ranked.slice(0,k);
 // Restore episode + immediate same-scope acceptance/correction exchange;
 // never recursively expand neighbours until the whole archive is selected.
 const picked=new Set(selected.flatMap(r=>index.episodes[r.index].sourceIds));
 const acceptance=/^(接受|采用|同意|确认|不用|不采用|改成|更正|纠正|最新)/u;
 for(const r of selected){
  const current=index.episodes[r.index],next=index.episodes[r.index+1],previous=index.episodes[r.index-1];
  if(next&&next.scope===current.scope&&acceptance.test(next.text))for(const id of next.sourceIds)picked.add(id);
  if(acceptanceBack&&previous&&previous.scope===current.scope&&acceptance.test(current.text))for(const id of previous.sourceIds)picked.add(id);
 }
 const result=restoreSources(index,[...picked]);
 return {...result,selectedEpisodes:selected.map(r=>({episodeId:index.episodes[r.index].id,sourceIds:index.episodes[r.index].sourceIds,score:r.score})),uncertain:!ranked.length,retrievalMs:performance.now()-start,modelCalls:0,billableTokens:0};
}
