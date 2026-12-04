import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {localNetworkEnvironment} from '../server/network-environment.js';
if(!process.argv.includes('--child')){
 const env=await localNetworkEnvironment(process.env),proxy=env.HTTPS_PROXY||env.https_proxy||env.HTTP_PROXY||env.http_proxy;
 const child=spawn(process.execPath,[import.meta.filename,'--child'],{cwd:process.cwd(),env:{...env,...(proxy?{USE_PROXY:'true',PROXY_URL:proxy}:{}),OPEN_WEBSEARCH_QUIET_STARTUP:'true'},stdio:'inherit'});
 child.on('exit',code=>process.exitCode=code);
}else{
 const {default:axios}=await import('../llm-task-tree-kit/node_modules/axios/index.js');
 const samples=[];
 axios.interceptors.request.use(c=>{c.__probe={began:performance.now(),method:c.method,host:new URL(c.url).host,path:new URL(c.url).pathname};return c;});
 axios.interceptors.response.use(r=>{samples.push({...r.config.__probe,durationMs:performance.now()-r.config.__probe.began,status:r.status,bytes:typeof r.data==='string'?Buffer.byteLength(r.data):null});return r;},e=>{if(e.config?.__probe)samples.push({...e.config.__probe,durationMs:performance.now()-e.config.__probe.began,errorCode:e.code});return Promise.reject(e);});
 const {searchDuckDuckGo}=await import('../llm-task-tree-kit/node_modules/open-websearch/build/engines/duckduckgo/searchDuckDuckGo.js');
 const start=performance.now();const outcomes=await Promise.all(['git worktree parallel coding agents isolated branches','LongMemEval agent memory long conversation evaluation'].map(async query=>{const began=performance.now();const results=await searchDuckDuckGo(query,15);const record={query,elapsedMs:performance.now()-began,resultCount:results.length,results};console.log(JSON.stringify({...record,results:undefined}));return record;}));
 const report={at:new Date().toISOString(),totalMs:performance.now()-start,outcomes,samples,note:'Same installed engine function in a separate process; interceptors only measure HTTP calls. Does not modify live daemon or replay business work.'};
 await writeFile('docs/web-search-research/ranking-experiment/duckduckgo-functions.json',JSON.stringify(report,null,2));
 console.log(JSON.stringify({totalMs:report.totalMs,samples}));
}
