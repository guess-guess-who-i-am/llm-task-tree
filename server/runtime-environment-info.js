import {spawn} from 'node:child_process';
import {access,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {isPythonEnvironmentDirectory} from './python-environments.js';

const probeCode=`import importlib.util,json,sys
modules={}
for name in ('playwright','pytest','pandas'):
 try:
  spec=importlib.util.find_spec(name)
  modules[name]={'available':spec is not None,'origin':spec.origin if spec else None}
 except (ImportError,ValueError):
  modules[name]={'available':False,'origin':None}
print(json.dumps({'executable':sys.executable,'version':sys.version.split()[0],'prefix':sys.prefix,'modules':modules}))`;

function probe(executable,{cwd,environment,signal}){
 return new Promise(resolve=>{
  let child,timer,settled=false,stdout='',stderr='',timedOut=false,overflow=false;
  const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolve(value);};
  try{child=spawn(executable,['-I','-c',probeCode],{cwd,env:environment,signal,stdio:['ignore','pipe','pipe']});}
  catch(error){finish({status:'failed',errorCode:error.code||'PYTHON_PROBE_FAILED'});return;}
  timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},3000);
  const append=(previous,text)=>{
   if(Buffer.byteLength(previous)+Buffer.byteLength(text)>65536){overflow=true;child.kill('SIGKILL');return previous;}
   return previous+text;
  };
  child.stdout.setEncoding('utf8').on('data',text=>{stdout=append(stdout,text);});
  child.stderr.setEncoding('utf8').on('data',text=>{stderr=append(stderr,text);});
  child.once('error',error=>finish({status:'failed',errorCode:error.code||'PYTHON_PROBE_FAILED'}));
  child.once('close',exitCode=>{
   if(timedOut||overflow||exitCode!==0){finish({status:'failed',exitCode,errorCode:timedOut?'PYTHON_PROBE_TIMEOUT':overflow?'PYTHON_PROBE_OUTPUT_LIMIT':'PYTHON_PROBE_FAILED'});return;}
   let value;try{value=JSON.parse(stdout);}catch{}
   if(!value||typeof value.executable!=='string'||typeof value.version!=='string'||typeof value.modules!=='object'){
    finish({status:'failed',exitCode,errorCode:'PYTHON_PROBE_INVALID_RECEIPT'});return;
   }
   finish({status:'available',...value,verified:true,browserLaunchVerified:false,...(stderr.trim()?{warning:true}:{})});
  });
 });
}

// On-demand only: ordinary turns do not spawn Python probes. The owner project
// remains a source of shared dependencies when isolated candidates exclude venv
// copies. A discovered name/path is never presented as a successful environment.
export async function discoverPythonRuntime({cwd,ownerProjectRoot=cwd,environment=process.env,signal}={}){
 signal?.throwIfAborted();
 const candidates=[],seen=new Set();
 const add=async(executable,source,environmentRoot)=>{
  try{
   await access(executable,constants.X_OK);const canonical=await realpath(executable);
   if(seen.has(canonical))return;seen.add(canonical);candidates.push({executable,source,...(environmentRoot?{environmentRoot}:{})});
  }catch(error){if(!['ENOENT','ENOTDIR','EACCES'].includes(error.code))throw error;}
 };
 const roots=[...(environment.VIRTUAL_ENV?[{root:path.resolve(environment.VIRTUAL_ENV),source:'active-venv'}]:[]),
  ...[...new Set([cwd,ownerProjectRoot])].flatMap(root=>['.venv','venv'].map(name=>({root:path.join(root,name),source:root===cwd?'workspace-venv':'owner-venv'})))];
 for(const {root,source}of roots)if(await isPythonEnvironmentDirectory(root)){
  for(const name of process.platform==='win32'?['Scripts/python.exe']:['bin/python','bin/python3'])await add(path.join(root,name),source,root);
 }
 for(const name of process.platform==='win32'?['python.exe','python3.exe']:['python3','python']){
  for(const directory of (environment.PATH||'').split(path.delimiter).filter(Boolean))await add(path.join(directory,name),'path');
 }
 const receipts=[];let selected=null;
 for(const candidate of candidates){
  // Prefer a verified shared/project venv; do not spawn every interpreter on
  // PATH merely to report one usable environment.
  if(selected){receipts.push({...candidate,status:'not-probed'});continue;}
  signal?.throwIfAborted();const receipt={...candidate,...await probe(candidate.executable,{cwd,environment,signal})};
  receipts.push(receipt);if(receipt.status==='available')selected=receipt;
 }
 signal?.throwIfAborted();
 return {status:selected?'available':'unavailable',selected,candidates:receipts.map(({modules,prefix,version,verified,browserLaunchVerified,...receipt})=>receipt),
  note:'解释器及模块来自实际探测；模块存在不代表浏览器已安装、能启动或业务测试通过。复用selected.executable，不复制依赖环境。'};
}
