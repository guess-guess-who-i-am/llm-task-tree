import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {readFile,writeFile,mkdir,rm,realpath,readdir,access} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
export async function findEncoder(){
 const cache=path.join(os.homedir(),'Library/Caches/ms-playwright');
 for(const name of (await readdir(cache)).filter(x=>/^ffmpeg-/.test(x)).sort().reverse()){
  const file=path.join(cache,name,'ffmpeg-mac');try{await access(file);return file;}catch{}
 }
 throw Error('未找到本机 Playwright 视频编码器');
}
export async function createVideoServer({roots,port=0,marker,encoder}={}){
 roots=await Promise.all(roots.map(r=>realpath(r)));
 encoder ||= await findEncoder();
 const token=randomBytes(32).toString('hex'),streams=new Map();
 const html=await readFile(new URL('./viewer.html',import.meta.url));
 let origin;
 const json=(res,status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
 const stop=item=>{const active=item.active;item.active=null;if(active){clearInterval(active.timer);active.proc.stdin.destroy();active.proc.kill();active.res.end();}};
 const expire=item=>{item.ended=true;item.frame=null;stop(item);};
 const body=async(req,max)=>{let size=0;const chunks=[];for await(const b of req){size+=b.length;if(size>max)throw Object.assign(Error('body too large'),{status:413});chunks.push(b);}return Buffer.concat(chunks);};
 const server=createServer(async(req,res)=>{
  try{
   res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
   if(req.headers.host!==new URL(origin).host||(req.headers.origin&&req.headers.origin!==origin.slice(0,-1))||req.headers['sec-fetch-site']==='cross-site'){res.writeHead(403).end();return;}
   const url=new URL(req.url,origin),route=url.pathname;
   if(req.method==='GET'&&route==='/'){
    res.setHeader('content-security-policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'");res.setHeader('content-type','text/html; charset=utf-8');res.end(html);return;
   }
   if(req.method==='GET'&&route==='/api/streams'){
    json(res,200,{streams:[...streams.values()].map(({id,label,ended,frames,updatedAt,error})=>({id,label,ended,frames,updatedAt,error}))});return;
   }
   const match=route.match(/^\/(video|demand|ingest|end)\/([a-zA-Z0-9-]+)$/);
   if(req.method==='GET'&&match?.[1]==='video'){
    const item=streams.get(match[2]);if(!item||item.ended){res.writeHead(404).end();return;}
    stop(item);
    const proc=spawn(encoder,['-hide_banner','-loglevel','error','-probesize','32','-analyzeduration','0','-f','image2pipe','-c:v','mjpeg','-r','8','-i','pipe:0','-an','-c:v','libvpx-vp9','-deadline','realtime','-cpu-used','8','-lag-in-frames','0','-threads','2','-b:v','600k','-g','8','-f','webm','-live','1','-cluster_time_limit','250','-flush_packets','1','pipe:1'],{stdio:['pipe','pipe','pipe']});
    res.writeHead(200,{'content-type':'video/webm'});res.flushHeaders();
    const active={proc,res,timer:null};item.active=active;item.error='';let errors='';
    proc.stderr.on('data',b=>{errors=(errors+b).slice(-2048);});
    proc.stdout.pipe(res);
    proc.stdin.on('error',()=>{});
    proc.on('error',error=>{item.error=error.message;if(item.active===active)stop(item);});
    proc.on('exit',code=>{if(code&&item.active===active){item.error=errors||'视频编码器退出';stop(item);}});
    active.timer=setInterval(()=>{if(item.frame&&!proc.stdin.destroyed&&proc.stdin.writableLength<1024*1024)proc.stdin.write(item.frame);},125);
    res.once('close',()=>{if(item.active===active)stop(item);});return;
   }
   if(req.headers.authorization!=='Bearer '+token){res.writeHead(403).end();return;}
   if(req.method==='POST'&&route==='/register'){
    const info=JSON.parse((await body(req,8192)).toString());
    if(!/^[a-zA-Z0-9-]{1,64}$/.test(info.id)||!Number.isInteger(info.pid)||typeof info.cwd!=='string'){res.writeHead(400).end();return;}
    const cwd=await realpath(info.cwd);
    if(!roots.some(root=>cwd===root||cwd.startsWith(root+path.sep))){res.writeHead(403).end();return;}
    if(!streams.has(info.id)){
     if(streams.size>=32){const old=[...streams.values()].find(x=>x.ended);if(old)streams.delete(old.id);else{res.writeHead(429).end();return;}}
     streams.set(info.id,{id:info.id,pid:info.pid,label:String(info.label||path.basename(cwd)).slice(0,160),ended:false,frames:0,updatedAt:null,seen:Date.now(),frame:null,active:null,error:''});
    }
    json(res,200,{ok:true});return;
   }
   const item=match&&streams.get(match[2]);if(!item){res.writeHead(404).end();return;}
   if(req.method==='GET'&&match[1]==='demand'){item.seen=Date.now();json(res,200,{watching:!!item.active});return;}
   if(req.method==='POST'&&match[1]==='ingest'){
    const frame=await body(req,1024*1024);
    if(frame[0]!==255||frame[1]!==216){res.writeHead(415).end();return;}
    if(item.active){item.frame=frame;item.frames++;item.updatedAt=Date.now();}json(res,200,{ok:true});return;
   }
   if(req.method==='POST'&&match[1]==='end'){expire(item);json(res,200,{ok:true});return;}
   res.writeHead(404).end();
  }catch(error){if(!res.headersSent)json(res,error.status||400,{error:error.message});else res.destroy();}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
 origin=`http://127.0.0.1:${server.address().port}/`;
 if(marker){
  await mkdir(path.dirname(marker),{recursive:true});
  // One viewer owns the marker. Do not orphan an existing native window.
  const previous=await readFile(marker,'utf8').then(JSON.parse).catch(()=>null);
  let alive=false;if(previous?.pid)try{process.kill(previous.pid,0);alive=true;}catch{}
  if(alive){server.close();throw Error('Agent 视频观察窗已在运行');}
  await writeFile(marker,JSON.stringify({origin,token,roots,pid:process.pid}),{mode:0o600});
 }
 const timer=setInterval(()=>{for(const item of streams.values())if(!item.ended&&Date.now()-item.seen>15000)expire(item);},5000);timer.unref();
 return {origin,token,streams,async close(){clearInterval(timer);for(const item of streams.values())expire(item);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));if(marker){const own=await readFile(marker,'utf8').then(JSON.parse).catch(()=>null);if(own?.token===token)await rm(marker,{force:true});}}};
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 const args=process.argv.slice(2),roots=[];for(let i=0;i<args.length;i++){if(args[i]==='--root'&&args[i+1])roots.push(args[++i]);else throw Error('Use --root <project>');}
 const app=await createVideoServer({roots,marker:path.join(os.homedir(),'.codex','agent-browser-observer.json')});
 console.log(app.origin);
 const stop=()=>void app.close().finally(()=>process.exit());process.once('SIGTERM',stop);process.once('SIGINT',stop);
}
