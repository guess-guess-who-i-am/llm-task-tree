// Read-only Chromium screencast. No OS input or browser control is exposed.
import {readFile,access,realpath} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
const configured=process.env.TASK_TREE_BROWSER_OBSERVER;
if(configured){
 try{await install(JSON.parse(configured));}catch(error){console.error('[Agent 视频观察窗] 未接入：'+error.message);}
}
async function install(config){
 let source='',script=process.argv[1];
 if(script)source=(await readFile(script,'utf8').catch(()=>'' )).slice(0,131072);
 else {const i=process.execArgv.findIndex(x=>x==='-e'||x==='--eval');if(i>=0)source=process.execArgv[i+1]||'';}
 if(!/playwright|chromium/.test(source))return;
 const u=new URL(config.origin);if(u.hostname!=='127.0.0.1'||u.protocol!=='http:')return;
 const candidates=[];
 if(process.env.QSCALE_PLAYWRIGHT_PATH)candidates.push(process.env.QSCALE_PLAYWRIGHT_PATH);
 for(const start of [script?path.dirname(path.resolve(script)):process.cwd(),process.cwd()]){
  let base=start;
  for(let i=0;i<6;i++,base=path.dirname(base))for(const suffix of ['node_modules/playwright/index.mjs','.runtime/node_modules/playwright/index.mjs','workbench/.runtime/node_modules/playwright/index.mjs'])candidates.push(path.join(base,suffix));
 }
 const seen=new Set();
 for(const candidate of candidates){
  try{await access(candidate);}catch{continue;}
  const actual=await realpath(candidate);if(seen.has(actual))continue;seen.add(actual);
  const module=await import(pathToFileURL(actual).href),type=module.chromium||module.default?.chromium;
  if(!type||type.__taskTreeObserver)continue;
  Object.defineProperty(type,'__taskTreeObserver',{value:true});
  const launch=type.launch.bind(type);
  type.launch=async(...args)=>{const browser=await launch(...args);try{attachBrowser(browser,config);}catch(error){console.error('[Agent 视频观察窗] 未接入：'+error.message);}return browser;};
 }
}
function attachBrowser(browser,config){
 const attached=new WeakSet();
 function context(ctx){if(attached.has(ctx))return;attached.add(ctx);ctx.on('page',p=>observe(p,config));for(const page of ctx.pages())observe(page,config);}
 const original=browser.newContext.bind(browser);
 browser.newContext=async(...args)=>{const ctx=await original(...args);context(ctx);return ctx;};
 // browser.newPage internally calls newContext in Playwright; cover it explicitly
 // as well, with page-level deduplication.
 const page=browser.newPage.bind(browser);
 browser.newPage=async(...args)=>{const p=await page(...args);context(p.context());return p;};
 for(const ctx of browser.contexts())context(ctx);
}
const observed=new WeakSet();
function observe(page,config){
 if(observed.has(page))return;observed.add(page);
 const id=randomUUID(),headers={'authorization':'Bearer '+config.token};
 let timer,session,closed=false,polling=false,uploading=false,last=0,registered=false,warned=false;
 const request=async(route,options={})=>{
  const response=await fetch(new URL(route,config.origin),{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(1800)});
  if(!response.ok)throw Error('HTTP '+response.status);return response;
 };
 const stop=async()=>{const s=session;session=null;if(s){await s.send('Page.stopScreencast').catch(()=>{});await s.detach().catch(()=>{});}};
 async function poll(){
  if(closed||polling)return;polling=true;
  try{
   if(!registered){await request('/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,pid:process.pid,cwd:process.cwd(),label:path.basename(process.cwd())+' · '+id.slice(0,4)})});registered=true;}
   const {watching}=await (await request('/demand/'+id)).json();
   if(closed)return;
   if(!watching){await stop();return;}
   if(session)return;
   const s=await page.context().newCDPSession(page);
   if(closed){await s.detach();return;}session=s;
   s.on('Page.screencastFrame',event=>{
    void s.send('Page.screencastFrameAck',{sessionId:event.sessionId}).catch(()=>{});
    if(closed||session!==s||uploading||Date.now()-last<110)return;
    last=Date.now();uploading=true;
    void request('/ingest/'+id,{method:'POST',body:Buffer.from(event.data,'base64')}).catch(error=>{if(!warned){warned=true;console.error('[Agent 视频观察窗] 画面传输暂停：'+error.message);}}).finally(()=>{uploading=false;});
   });
   await s.send('Page.startScreencast',{format:'jpeg',quality:60,maxWidth:960,maxHeight:640,everyNthFrame:4});
  }catch(error){await stop();if(!warned){warned=true;console.error('[Agent 视频观察窗] 连接暂不可用：'+error.message);}}
  finally{polling=false;}
 }
 page.once('close',()=>{closed=true;clearInterval(timer);void stop();if(registered)void request('/end/'+id,{method:'POST'}).catch(()=>{});});
 timer=setInterval(()=>void poll(),1000);timer.unref();void poll();
}
