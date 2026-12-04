import {spawn} from 'node:child_process';
import {readFile,writeFile,rename} from 'node:fs/promises';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {runCase} from './benchmark-review-efficiency.mjs';
import {trial} from './benchmark-review-evidence-packet.mjs';

const destination='docs/review-efficiency-20261013/paired-repeat.json';
if(process.argv.includes('--case')){
 const config=JSON.parse(process.argv[process.argv.indexOf('--case')+1]);
 let last=0,chars=0,round=0,tools=0;
 const progress=e=>{
  if(e.method==='model/request-started')round=e.params.round;
  if(e.method==='tool/completed')tools++;
  if(e.method==='item/updated')chars+=String(e.params.item?.delta||'').length;
  const now=Date.now();
  if(now-last>=10000||e.method==='model/request-started'||e.method==='tool/completed'){
   process.stderr.write(JSON.stringify({at:new Date().toISOString(),id:config.id,round,tools,chars,event:e.method})+'\n');last=now;
  }
 };
 try{
  const result=config.method==='packet'
   ?await trial({id:config.id,ids:[config.fixtureId]},progress)
   :await runCase(config,progress);
  process.stdout.write(JSON.stringify(result)+'\n');
 }catch(e){process.stdout.write(JSON.stringify({...config,status:'failed',error:e.message,finishedAt:new Date().toISOString()})+'\n');}
}else if(process.argv.includes('--live')){
 let record;try{record=JSON.parse(await readFile(destination,'utf8'));}catch{}
 record||={schema:'review-paired-repeat/v1',startedAt:new Date().toISOString(),cases:[],
  limitation:'One additional matched-wave repetition on four fixed candidates, not live Worker generation or proof of statistical equivalence. Full Hook and same model preserved.'};
 const fixtures=['good-full','unicode-defect','weakened-test','false-tree'];
 const plans=fixtures.flatMap((fixtureId,i)=>(i%2?['packet','full-agent']:['full-agent','packet']).map(method=>({id:'repeat-'+method+'--'+fixtureId,method,fixtureId})));
 const environment=await localNetworkEnvironment();let saves=Promise.resolve();
 const save=()=>{const json=JSON.stringify(record,null,2)+'\n';saves=saves.then(async()=>{await writeFile(destination+'.tmp',json);await rename(destination+'.tmp',destination);});return saves;};
 await save();
 await Promise.all(plans.filter(p=>!record.cases.some(c=>c.id===p.id&&c.finishedAt)).map(async config=>{
  const startedAt=new Date().toISOString();
  const child=spawn(process.execPath,[import.meta.filename,'--case',JSON.stringify(config)],{cwd:process.cwd(),env:{...environment,REVIEW_PACKET_WORKSPACE:config.id},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  await new Promise(resolve=>{child.once('error',e=>{stderr+=e.message;resolve();});child.once('exit',resolve);});
  let result;try{result=JSON.parse(stdout.trim());}catch{result={status:'failed',error:'Missing child JSON',finishedAt:new Date().toISOString()};}
  record.cases.push({...config,startedAt,...result,progress:stderr});await save();
  console.log(JSON.stringify({id:config.id,status:result.status,wallMs:result.wallMs}));
 }));
 record.finishedAt=new Date().toISOString();await save();
}
