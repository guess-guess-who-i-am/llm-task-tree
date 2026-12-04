// Read-only live HTTP measurement. Does not start, stop or modify user tasks.
import {writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
const url=process.argv[2]||'http://127.0.0.1:5380';
const runs=(await fetch(url+'/api/codex/runs').then(r=>r.json())).runs;
const run=runs.filter(r=>['completed','failed','stopped'].includes(r.status)).sort((a,b)=>JSON.stringify(b).length-JSON.stringify(a).length)[0];
if(!run)throw Error('No terminal run for a non-mutating measurement');
const endpoint=url+'/api/codex/run/'+encodeURIComponent(run.id);
const warm=await fetch(endpoint);await warm.arrayBuffer();const etag=warm.headers.get('etag');
if(!etag)throw Error('Running server has no validator; update idle service first');
const samples=[];
for(const conditional of [false,true]){
 let bytes=0,parseMs=0;const start=performance.now(),requests=[];
 for(let n=0;n<30;n++){
  const t=performance.now(),r=await fetch(endpoint,{headers:conditional?{'if-none-match':etag}:{}});const text=await r.text();bytes+=Buffer.byteLength(text);
  if(r.status===200){const p=performance.now();JSON.parse(text);parseMs+=performance.now()-p;}
  if(r.status!==(conditional?304:200))throw Error('Unexpected status '+r.status);
  requests.push({index:n,status:r.status,ms:performance.now()-t});
 }
 samples.push({conditional,requests:30,bytes,parseMs,wallMs:performance.now()-start,measurements:requests});
}
const report={at:new Date().toISOString(),url,nodeId:run.nodeId,scope:'same terminal state, sequential HTTP requests per arm; no artificial business-task concurrency',samples};
await writeFile(new URL('../docs/ide-local-polling-measured.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
