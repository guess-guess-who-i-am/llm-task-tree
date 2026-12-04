// Post-hoc audit: apply the same newly observed counterexample to every saved
// artifact. Keep original scores and paid samples immutable.
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';import {pathToFileURL} from 'node:url';import assert from 'node:assert/strict';
const reports=[];
for(const input of process.argv.slice(2)){
 const data=JSON.parse(await readFile(input,'utf8'));
 for(const item of data.cases){
  const row={input,id:item.id,status:item.status,tests:[]};
  const test=item.family==='complex'?{id:'large-weight-path',input:{nodes:['s','a','b','t'],edges:[['s','a',1],['a','b',1],['b','t',9007199254740992],['s','t',9007199254740992]],start:'s',end:'t'},expected:{distance:9007199254740992,path:['s','t']}}
   :item.family==='medium'?{id:'large-value-window',input:{values:[9007199254740992,1,1],width:2},expected:[4503599627370496,1]}:null;
  if(test){try{
   const {default:fn}=await import(pathToFileURL(path.join(item.fixture,'lib/part3.mjs')).href);
   const before=JSON.stringify(test.input),actual=fn(test.input);
   assert.deepEqual(actual,test.expected);assert.equal(JSON.stringify(test.input),before);
   row.tests.push({id:test.id,ok:true,actual});
  }catch(error){row.tests.push({id:test.id,ok:false,error:error.message});}}
  reports.push(row);
 }
}
const output=path.resolve('docs/allocation-latency-20261114/common-boundary-audit.json');
await writeFile(output,JSON.stringify({scope:'Post-hoc common numerical counterexamples; original predeclared scores unchanged. Passing these is not complete correctness.',reports},null,2)+'\n');
console.log(JSON.stringify({output,results:reports.map(row=>({id:row.id,input:path.basename(row.input),tests:row.tests.map(({id,ok})=>({id,ok}))}))}));
