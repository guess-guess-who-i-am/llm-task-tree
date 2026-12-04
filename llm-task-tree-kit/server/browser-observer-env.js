import {readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
export const observerMarker=path.join(os.homedir(),'.codex','agent-browser-observer.json');
const preload=fileURLToPath(new URL('./browser-observer-preload.mjs',import.meta.url));
export async function browserObserverEnv({cwd,env=process.env,marker=observerMarker}={}){
 try{
  const info=JSON.parse(await readFile(marker,'utf8'));
  const url=new URL(info.origin);
  if(url.hostname!=='127.0.0.1'||url.protocol!=='http:'||!Number.isInteger(info.pid)||!info.token||!Array.isArray(info.roots))return env;
  process.kill(info.pid,0);
  const actual=await realpath(cwd||process.cwd());
  if(!info.roots.some(root=>actual===root||actual.startsWith(root+path.sep)))return env;
  const option=`--import ${JSON.stringify(preload)}`;
  return {...env,NODE_OPTIONS:env.NODE_OPTIONS?.includes(option)?env.NODE_OPTIONS:[env.NODE_OPTIONS,option].filter(Boolean).join(' '),TASK_TREE_BROWSER_OBSERVER:JSON.stringify({origin:info.origin,token:info.token})};
 }catch(error){
  if(!['ENOENT','ESRCH'].includes(error.code)&&!(error instanceof SyntaxError))console.error('[Agent 视频观察窗] 配置不可用：'+error.message);
  return env;
 }
}
