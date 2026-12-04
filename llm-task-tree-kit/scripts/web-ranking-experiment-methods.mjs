// Experiment-only ranking alternatives. No network/model calls and no filtering.
import { createHash } from 'node:crypto';
export function terms(text) {
  const words=String(text || '').replace(/<[^>]+>/g,' ').toLowerCase().match(/[a-z0-9_-]+|[\u3400-\u9fff]+/g)||[];
  return words.flatMap(w=>/[\u3400-\u9fff]/.test(w)?(w.length<2?[w]:Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2))):[w]).filter(w=>w.length>1&&!new Set(['the','and','for','with','from','how','our','this','that','of','to','in','on','is','are']).has(w));
}
const text=r=>[r.title,r.content,...(r.matches||[]).map(m=>m.content)].filter(Boolean).join(' ');
export function bm25Scores(results,query) {
  const docs=results.map(r=>terms(text(r))),n=docs.length,avg=docs.reduce((s,d)=>s+d.length,0)/(n||1)||1;
  const qs=[...new Set(terms(query))],df=new Map(qs.map(q=>[q,docs.filter(d=>d.includes(q)).length]));
  return docs.map(d=>qs.reduce((s,q)=>{const tf=d.filter(t=>t===q).length,idf=Math.log(1+(n-df.get(q)+0.5)/(df.get(q)+0.5));return s+(tf?idf*tf*2.2/(tf+1.2*(0.25+0.75*d.length/avg)):0);},0));
}
function fuseRanks(results,lists) {
  const scores=results.map(()=>0);
  for(const list of lists)list.forEach((i,rank)=>scores[i]+=1/(60+rank+1));
  return scores;
}
const order=scores=>scores.map((_,i)=>i).sort((a,b)=>scores[b]-scores[a]||a-b);
function diversify(results,base,lambda,{coverage=false}={}) {
  const max=Math.max(...base,1e-9),sets=results.map(r=>new Set(terms(r.title))),selected=[],remaining=new Set(results.map((_,i)=>i)),usedDirections=new Set();
  // Diversify the front reading window only; keep the entire remaining tail.
  while(remaining.size && selected.length<20){let best=-1,bestScore=-Infinity;
    for(const i of remaining){let redundancy=0;for(const j of selected){const common=[...sets[i]].filter(t=>sets[j].has(t)).length;redundancy=Math.max(redundancy,common/(sets[i].size+sets[j].size-common||1));}
      const directions=(results[i].matches||[]).map(m=>m.direction||m.query),novel=coverage&&directions.some(d=>!usedDirections.has(d));
      const score=lambda*base[i]/max-(1-lambda)*redundancy+(novel?(1-lambda):0);
      if(score>bestScore){best=i;bestScore=score;}}
    selected.push(best);remaining.delete(best);for(const m of results[best].matches||[])usedDirections.add(m.direction||m.query);
  }
  return [...selected,...order(base).filter(i=>remaining.has(i))];
}
export const METHOD_NAMES=['rrf','best-rank','votes','query-bm25','goal-bm25','hybrid-rrf','mmr-0.5','mmr-0.7','mmr-0.9','coverage-mmr','rrf-mmr','rrf-coverage'];
export function rankMethods(results,goal) {
  const raw=results.map(r=>r.rankScore||0),goalScores=bm25Scores(results,goal),queries=[...new Set(results.flatMap(r=>(r.matches||[]).map(m=>m.query)))];
  const queryLists=queries.map(q=>order(bm25Scores(results,q))),queryScores=fuseRanks(results,queryLists);
  const hybrid=fuseRanks(results,[order(raw),order(goalScores)]);
  const lists={rrf:order(raw),'best-rank':order(results.map(r=>1/Math.min(...r.matches.map(m=>m.rank)))),'votes':order(results.map(r=>new Set(r.matches.map(m=>m.query)).size)),
    'query-bm25':order(queryScores),'goal-bm25':order(goalScores),'hybrid-rrf':order(hybrid)};
  for(const lambda of [0.5,0.7,0.9])lists[`mmr-${lambda}`]=diversify(results,hybrid,lambda);
  lists['coverage-mmr']=diversify(results,hybrid,0.7,{coverage:true});
  lists['rrf-mmr']=diversify(results,raw,0.7);
  lists['rrf-coverage']=diversify(results,raw,0.7,{coverage:true});
  return lists;
}
export const candidateId=r=>createHash('sha256').update(r.canonicalUrl||r.url).digest('hex').slice(0,12);
export function measures(indices,results,labels,subquestions,k) {
  const top=indices.slice(0,k),known=top.map(i=>labels.get(candidateId(results[i])));
  const covered=new Set(known.flatMap(l=>l?.score>=2?l.supports||[]:[]));
  const gain=l=>l?2**l.score-1:0,dcg=ls=>ls.reduce((s,l,i)=>s+gain(l)/Math.log2(i+2),0);
  const ideal=[...labels.values()].sort((a,b)=>b.score-a.score).slice(0,k);
  return {k,judged:known.filter(Boolean).length,precision:known.filter(l=>l?.score>=2).length/(top.length||1),directPrecision:known.filter(l=>l?.score===3).length/(top.length||1),coverage:[...covered].filter(s=>subquestions.includes(s)).length/(subquestions.length||1),ndcg:dcg(known)/(dcg(ideal)||1)};
}
