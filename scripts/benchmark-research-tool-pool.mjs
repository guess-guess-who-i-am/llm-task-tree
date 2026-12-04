import http from 'node:http';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {runReadWaves} from '../server/read-wave.js';
import {createAgentWebTools} from '../server/agent-web-tools.js';

const dir='docs/web-search-research/tool-pool-experiment';await mkdir(dir,{recursive:true});
const temp=await mkdtemp(path.join(os.tmpdir(),'ide-research-pool-'));
const hash=content=>createHash('sha256').update(content).digest('hex');
// Baseline is the previous scheduling policy: fixed twenty-wide wave barrier,
// successful width stays at the hard cap. All fixture HTTP requests succeed.
async function legacyWaves(items,execute){const out=[];for(let i=0;i<items.length;i+=20)out.push(...await Promise.all(items.slice(i,i+20).map(execute)));return out;}
const records=[],network=[],ioHeavy=process.argv.includes('--io-heavy');let active=0,peak=0;
const server=http.createServer((req,res)=>{
  const id=Number(req.url.split('/').at(-1));active++;peak=Math.max(peak,active);
  setTimeout(()=>{res.writeHead(200,{'content-type':'text/plain; charset=utf-8'});res.end(`资料${id}:`+'完整中文'.repeat(1000));active--;},ioHeavy?(id===0?1000:200):(id===0?260:40));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
try{
  const web=createAgentWebTools({cwd:temp,env:process.env});
  const urls=Array.from({length:100},(_,i)=>`http://127.0.0.1:${server.address().port}/${i}`);
  for(let repeat=0;repeat<3;repeat++)for(const mode of repeat%2?['rolling100','rolling20','legacy20']:['legacy20','rolling20','rolling100']){
    peak=0;const began=performance.now(),spans=[];
    const execute=async url=>{const start=performance.now();const result=await web.fetch_url({url});spans.push({url,startMs:start-began,endMs:performance.now()-began});return hash(result.content);};
    const output=mode==='legacy20'?await legacyWaves(urls,execute):await runReadWaves(urls,execute,{initialWidth:mode==='rolling20'?20:100});
    const record={repeat,mode,elapsedMs:performance.now()-began,peak,count:output.length,digests:output,spans};records.push(record);console.log(JSON.stringify({...record,digests:undefined,spans:undefined}));
  }
}finally{await new Promise(resolve=>server.close(resolve));}
const publicSources=['https://raw.githubusercontent.com/SqueezeAILab/LLMCompiler/main/README.md','https://docs.searxng.org/admin/settings/settings_outgoing.html','https://docs.firecrawl.dev/features/batch-scrape','https://www.elastic.co/docs/reference/elasticsearch/rest-apis/reciprocal-rank-fusion'];
const web=createAgentWebTools({cwd:temp,env:process.env});
for(let repeat=0;repeat<(ioHeavy?0:2);repeat++)for(const mode of repeat%2?['parallel','serial']:['serial','parallel']){
  const began=performance.now();const execute=async(url,index)=>{
    const started=performance.now(),file=`${mode}-${repeat}-${index}.txt`;
    try{const receipt=await web.download_file({url,path:file});const content=await readFile(path.join(temp,file));await writeFile(`${dir}/public-${mode}-${repeat}-${index}.txt`,content);return {url,elapsedMs:performance.now()-started,...receipt};}
    catch(error){return {url,elapsedMs:performance.now()-started,error:error.message};}
  };
  const result=mode==='parallel'?await runReadWaves(publicSources,execute):await publicSources.reduce(async(previous,url,index)=>[...await previous,await execute(url,index)],Promise.resolve([]));
  const record={repeat,mode,elapsedMs:performance.now()-began,result};network.push(record);console.log(JSON.stringify({...record,result:result.map(r=>({url:r.url,elapsedMs:r.elapsedMs,ok:r.ok,error:r.error,bytes:r.bytes,sha256:r.sha256}))}));
}
const report={at:new Date().toISOString(),temp,ioHeavy,records,network,equalControlledOutputs:records.every(r=>JSON.stringify(r.digests)===JSON.stringify(records[0].digests)),note:'Real curl/parser over a controlled local HTTP server, plus public downloads. No business node execution or extra model/Hook calls. Public pages can change and network conditions differ.'};
await writeFile(`${dir}/${ioHeavy?'io-heavy-results':'results'}.json`,JSON.stringify(report,null,2)+'\n');
if(!report.equalControlledOutputs)process.exitCode=1;
