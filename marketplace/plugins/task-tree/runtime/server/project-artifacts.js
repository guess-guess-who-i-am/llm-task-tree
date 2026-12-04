import {readFile,realpath,stat} from 'node:fs/promises';
import path from 'node:path';

const types={'.html':'text/html; charset=utf-8','.htm':'text/html; charset=utf-8',
 '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.avif':'image/avif','.svg':'image/svg+xml',
 '.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8',
 '.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf'};

const resizeScript=`<style>img,svg,canvas{max-width:100%;height:auto}body{overflow-wrap:anywhere}</style><script>(()=>{const report=()=>{const range=document.createRange();range.selectNodeContents(document.body);parent.postMessage({type:'task-tree/artifact-size',height:Math.ceil(range.getBoundingClientRect().bottom+16)},'*');};new ResizeObserver(report).observe(document.body);addEventListener('load',report);report();})();</script>`;

// Serve the actual bytes, preserving relative asset URLs inside generated HTML.
// realpath prevents a project symlink from exposing files outside that project.
export async function serveProjectArtifact(req,res,projectRoot){
 try{
  const url=new URL(req.url,'http://localhost');
  const requested=decodeURIComponent(url.pathname.slice('/api/artifact/'.length));
  if(!requested||requested.includes('\0'))throw Object.assign(Error('缺少预览文件路径'),{status:400});
  const root=await realpath(projectRoot),file=await realpath(path.resolve(root,requested));
  if(!file.startsWith(root+path.sep))throw Object.assign(Error('预览文件不在当前项目内'),{status:403});
  const type=types[path.extname(file).toLowerCase()];
  if(!type)throw Object.assign(Error('此文件类型不能作为页面或图片预览'),{status:415});
  if(!(await stat(file)).isFile())throw Object.assign(Error('预览目标不是文件'),{status:400});
  let body=await readFile(file);
  if(type.startsWith('text/html')){
   const html=body.toString('utf8');
   body=Buffer.from(/<\/body\s*>/i.test(html)?html.replace(/<\/body\s*>/i,()=>resizeScript+'</body>'):html+resizeScript);
  }
  res.writeHead(200,{'content-type':type,'cache-control':'no-cache','x-content-type-options':'nosniff',
   'content-security-policy':"sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline' https: blob:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: blob: http: https:; font-src 'self' data: https:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"});
  res.end(req.method==='HEAD'?undefined:body);
 }catch(error){
  res.writeHead(error.status||(error.code==='ENOENT'?404:error instanceof URIError?400:500),{'content-type':'text/plain; charset=utf-8'});
  res.end(error.message);
 }
}
