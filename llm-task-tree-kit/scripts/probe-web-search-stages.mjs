import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {load} from 'cheerio';
const env=await localNetworkEnvironment(process.env);if(env.HTTPS_PROXY&&!env.https_proxy)env.https_proxy=env.HTTPS_PROXY;
const queries=['git worktree parallel coding agents isolated branches','LongMemEval agent memory long conversation evaluation'];
function curl(args){return new Promise(resolve=>{const began=performance.now();const c=spawn('curl',['--silent','--show-error','--compressed','--location','--connect-timeout','15','--max-time','90','--write-out','\nIDE_TIMING%{json}',...args],{env,stdio:['ignore','pipe','pipe']});let out='',err='';c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);c.on('error',e=>resolve({error:e.message}));c.on('close',code=>{const at=out.lastIndexOf('\nIDE_TIMING');let timing;try{timing=JSON.parse(out.slice(at+11));}catch{}resolve({code,elapsedMs:performance.now()-began,timing,content:out.slice(0,at),error:err});});});}
const records=await Promise.all(queries.flatMap(query=>['preload','html'].map(async mode=>{
 const url=mode==='preload'?`https://duckduckgo.com/?q=${encodeURIComponent(query)}&t=h_&ia=web`:'https://html.duckduckgo.com/html/';
 const result=await curl(['--user-agent','Mozilla/5.0',...(mode==='html'?['--data-urlencode',`q=${query}`]:[]),'--url',url]);
 const $=load(result.content||'');const links=$('a.result__a').map((_,e)=>({title:$(e).text(),url:$(e).attr('href')})).get();
 const entry={query,mode,url,...result,title:$('title').text(),resultCount:links.length,results:links};console.log(JSON.stringify({query,mode,elapsedMs:entry.elapsedMs,code:entry.code,httpStatus:entry.timing?.http_code,firstByteMs:(entry.timing?.time_starttransfer||0)*1000,resultCount:entry.resultCount,error:entry.error}));return entry;
})));
await writeFile('docs/web-search-research/ranking-experiment/engine-stages.json',JSON.stringify({at:new Date().toISOString(),records,note:'Separate curl probes, not instrumentation of the earlier daemon requests; shared network conditions may differ. Full response pages retained.'},null,2));
