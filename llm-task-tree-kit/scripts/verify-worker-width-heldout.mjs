// Post-run, read-only validation. These inputs never enter model prompts.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const copy=x=>structuredClone(x);
const lex=(a,b)=>a<b?-1:a>b?1:0;
export function heldoutCases(){
  const cases=Array.from({length:8},()=>[]);
  const add=(i,input,expected)=>cases[i].push({input,expected});
  const bad=(i,input)=>cases[i].push({input,throws:true});
  let seed=1729;
  const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  const fields=['','a','b,c','x"y','line\nnext','甲\r\n乙'];
  for(let k=0;k<18;k++){
    const rows=Array.from({length:1+rand(3)},()=>Array.from({length:2+rand(3)},()=>fields[rand(fields.length)]));
    const text=rows.map(row=>row.map(s=>'"'+s.replaceAll('"','""')+'"').join(',')).join(k%2?'\r\n':'\n')+(k%3?'\n':'');
    add(0,text,rows);
  }
  bad(0,'a,"unclosed\n');
  for(let mask=0;mask<64;mask++){
    const nodes=['a','b','c','d'];let bit=0;
    const edges=nodes.flatMap((a,i)=>nodes.slice(i+1).flatMap(b=>(mask&(1<<bit++))?[[a,b]]:[]));
    let remaining=[...nodes];const layers=[];
    while(remaining.length){const layer=remaining.filter(n=>!edges.some(([a,b])=>b===n&&remaining.includes(a)));layers.push(layer);remaining=remaining.filter(n=>!layer.includes(n));}
    add(1,{nodes:[...nodes].reverse(),edges:[...edges,...edges]},layers);
  }
  bad(1,{nodes:['a','b','c'],edges:[['a','b'],['b','c'],['c','a']]});
  for(let k=0;k<24;k++){
    const capacity=k%4,operations=[],state=[],expected=[];let now=0;
    for(let step=0;step<24;step++){
      now+=rand(3);const key=['a','b','c'][rand(3)];
      for(let i=state.length-1;i>=0;i--)if(now>=state[i].until)state.splice(i,1);
      const index=state.findIndex(e=>e.key===key);
      if(rand(3)===0){operations.push({op:'get',key,now});expected.push(index<0?null:state[index].value);if(index>=0)state.push(state.splice(index,1)[0]);}
      else{const ttl=rand(8)-1,value=step;operations.push({op:'put',key,value,now,ttl});if(index>=0)state.splice(index,1);if(ttl>0&&capacity){state.push({key,value,until:now+ttl});if(state.length>capacity)state.shift();}}
    }
    add(2,{capacity,operations},expected);
  }
  for(let k=0;k<36;k++){
    const nodes=['a','b','c','d','e'],edges=[];
    for(const a of nodes)for(const b of nodes)if(a!==b&&rand(3)===0)edges.push([a,b,rand(4)]);
    const start=nodes[rand(5)],end=nodes[rand(5)];let best=null;
    function visit(p,d){const n=p.at(-1);if(n===end){if(!best||d<best.distance||(d===best.distance&&lex(p.join('\0'),best.path.join('\0'))<0))best={distance:d,path:p};return;}
      for(const[a,b,w]of edges)if(a===n&&!p.includes(b))visit([...p,b],d+w);
    }
    visit([start],0);add(3,{nodes,edges,start,end},best);
  }
  for(let k=0;k<18;k++){
    const jobs=['a','b','c','d'].map((id,i,ids)=>({id,duration:1+rand(3),dependsOn:ids.slice(0,i).filter(()=>rand(3)===0)}));
    const capacity=1+rand(3),done=new Set(),active=[],result=[];let t=0;
    while(done.size<jobs.length){
      for(let i=active.length-1;i>=0;i--)if(active[i].end===t)done.add(active.splice(i,1)[0].id);
      for(const job of jobs)if(active.length<capacity&&!done.has(job.id)&&!active.some(j=>j.id===job.id)&&job.dependsOn.every(d=>done.has(d))){const record={id:job.id,start:t,end:t+job.duration};result.push(record);active.push(record);}
      if(done.size<jobs.length)t++;
    }
    add(4,{jobs:[...jobs].reverse(),capacity},result);
  }
  bad(4,{capacity:2,jobs:[{id:'a',duration:1,dependsOn:['missing']}]});
  add(5,{document:{'a/b':{'~key':[1,2]}},operations:[{op:'add',path:'/a~1b/~0key/0',value:0},{op:'remove',path:'/a~1b/~0key/2'}]},{'a/b':{'~key':[0,1]}});
  add(5,{document:{a:1},operations:[{op:'test',path:'',value:{a:1}},{op:'remove',path:''}]},null);
  add(5,{document:[1,2],operations:[{op:'replace',path:'/0',value:{x:1}},{op:'add',path:'/-',value:3}]},[{x:1},2,3]);
  bad(5,{document:{},operations:[{op:'replace',path:'/missing',value:1}]});
  bad(5,{document:[1],operations:[{op:'remove',path:'/2'}]});
  const versions=['0.9.9','1.0.0-alpha','1.0.0-alpha.1','1.0.0-alpha.2','1.0.0-alpha.10','1.0.0-alpha.beta','1.0.0-beta','1.0.0-beta.2','1.0.0-beta.11','1.0.0-rc.1','1.0.0','1.0.1','2.0.0'];
  for(let i=0;i<versions.length;i++)for(let j=0;j<versions.length;j++)add(6,[versions[i]+'+build.1',versions[j]+'+other'],Math.sign(i-j));
  for(let k=0;k<32;k++){
    const windows=Array.from({length:4},()=>[rand(12),rand(12)]),blocked=Array.from({length:3},()=>[rand(12),rand(12)]);
    const result=[];
    for(let p=0;p<12;p++)if(windows.some(([a,b])=>a<=p&&p<b)&&!blocked.some(([a,b])=>a<=p&&p<b)){if(result.at(-1)?.[1]===p)result.at(-1)[1]++;else result.push([p,p+1]);}
    add(7,{windows,blocked},result);
  }
  return cases;
}
export function validateHeldout(functions){
  const results=heldoutCases().map((cases,i)=>{
    let checked=0;
    for(const item of cases){
      try{const input=copy(item.input),before=copy(input);if(item.throws)assert.throws(()=>functions[i](input));else assert.deepEqual(functions[i](input),item.expected);assert.deepEqual(input,before);checked++;}
      catch(error){return {module:i,ok:false,checked,total:cases.length,error:error.message,input:item.input};}
    }
    return {module:i,ok:true,checked,total:cases.length};
  });
  return {ok:results.every(r=>r.ok),passed:results.filter(r=>r.ok).length,total:results.length,results};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const file=path.resolve(process.argv[2]),raw=JSON.parse(await readFile(file));
  if(!raw.finishedAt)throw Error('Wait for natural completion before checking frozen artifacts');
  const cases=[];
  for(const c of raw.cases){
    const functions=await Promise.all(Array.from({length:8},async(_,i)=>{try{return(await import(pathToFileURL(path.join(c.root,'lib',`part${i}.mjs`)))).default;}catch{return()=>{throw Error('module unavailable');};}}));
    cases.push({id:c.id,...validateHeldout(functions)});
  }
  await writeFile(file.replace(/\.json$/,'.heldout.json'),JSON.stringify({schema:'worker-width-heldout/v1',createdAt:new Date().toISOString(),readOnly:true,source:file,cases},null,2)+'\n');
  console.log(JSON.stringify(cases.map(c=>({id:c.id,passed:c.passed,checks:c.results.reduce((n,r)=>n+r.checked,0),failed:c.results.filter(r=>!r.ok)})),null,2));
}
