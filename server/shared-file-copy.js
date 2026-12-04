import {constants} from 'node:fs';
import {copyFile,lstat} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
const execute=promisify(execFile);
// libuv's COPYFILE_FICLONE_FORCE returns ENOSYS on the deployed macOS Node.
// Use the OS API directly: unlike `cp -c`, clonefile never falls back to a
// full copy while telling retention that physical blocks were shared.
const cloneScript='import ctypes,os,sys; lib=ctypes.CDLL("/usr/lib/libSystem.B.dylib",use_errno=True); clone=lib.clonefile; clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint]; clone.restype=ctypes.c_int; result=clone(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),1); sys.exit(ctypes.get_errno() if result else 0)';
export const cloneUnsupported=error=>['ENOSYS','ENOTSUP','EOPNOTSUPP','EXDEV','EINVAL','ENOENT',18,22,45,78].includes(error.code);
export async function cloneFile(source,target,{signal}={}){
 if(process.platform==='darwin')await execute('/usr/bin/python3',['-c',cloneScript,source,target],{signal,timeout:5000});
 else await copyFile(source,target,constants.COPYFILE_FICLONE_FORCE);
}
// One recursive clonefile replaces a per-file walk. The kernel clones the
// whole hierarchy with copy-on-write metadata, so a 149k-entry project costs a
// single syscall instead of a stat/clone/hash round trip per entry. The
// destination must not exist; callers treat failure as "no template available".
const treeCloneScript=String.raw`
import ctypes,os,sys
lib=ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True)
clone=lib.clonefile;clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint];clone.restype=ctypes.c_int
if clone(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),0):
 sys.exit(ctypes.get_errno())
`;
export async function cloneTree(source,target,{signal}={}){
 signal?.throwIfAborted();
 if(process.platform==='darwin'){
  await execute('/usr/bin/python3',['-c',treeCloneScript,source,target],{signal,timeout:600000});
  return;
 }
 // Reflink-capable filesystems clone a directory tree without a JS walk;
  // "auto" stays correct (a full copy) on filesystems that cannot share.
 await execute('cp',['-a','--reflink=auto','--',source,target],{signal,timeout:600000});
}

export async function copySharedFile(source,target){
 // Small text inputs should keep the original in-process copy latency. A
 // native-helper launch only pays for itself when it can share sizable data.
 if((await lstat(source)).size<65536)return copyFile(source,target);
 try{await cloneFile(source,target);}
 catch(error){if(!cloneUnsupported(error)&&!error.killed)throw error;await copyFile(source,target);}
}

// macOS libuv cannot request clonefile. Amortize the native helper over a
// sizable review batch, without hashing files that only need an isolated copy.
const batchCloneScript=String.raw`
import ctypes,errno,json,os,sys
accepted=[];failure=None
lib=ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True)
clone=lib.clonefile;clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint];clone.restype=ctypes.c_int
for index,row in enumerate(json.load(sys.stdin)):
 if clone(os.fsencode(row['source']),os.fsencode(row['target']),1):
  code=ctypes.get_errno()
  if code in [errno.EXDEV,errno.EINVAL,errno.ENOTSUP,errno.ENOSYS]: break
  failure={'code':errno.errorcode.get(code,str(code)),'message':os.strerror(code),'path':row['source']};break
 accepted.append(index)
print(json.dumps({'accepted':accepted,'error':failure}))
`;
export async function cloneFilesMac(rows,{signal}={}){
 signal?.throwIfAborted();
 if(!rows.length)return [];
 const operation=execute('/usr/bin/python3',['-c',batchCloneScript],{signal,maxBuffer:1024*1024});
 // Abort must stop the writer before the caller removes its temporary copy.
 const closed=new Promise(resolve=>operation.child.once('close',resolve));
 operation.child.stdin.on('error',()=>{});operation.child.stdin.end(JSON.stringify(rows));
 let result;
 try{result=JSON.parse((await operation).stdout);}finally{await closed;}
 if(result.error)throw Object.assign(new Error(result.error.message),result.error);
 return result.accepted;
}

// Large checkouts can contain thousands of assets. Verify private clones in
// one native helper instead of launching Python once per file on macOS.
const verifiedCloneScript=String.raw`
import ctypes,errno,hashlib,json,os,stat,sys
rows=json.load(sys.stdin);accepted=[];verified={}
metrics={'hashedFiles':0,'hashedBytes':0,'reusedFiles':0,'reusedBytes':0}
lib=ctypes.CDLL('/usr/lib/libSystem.B.dylib',use_errno=True)
clone=lib.clonefile;clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint];clone.restype=ctypes.c_int
for index,row in enumerate(rows):
 target=row['target'];keep=False
 try:
  root=row.get('sourceRoot')
  if root:
   relative=os.path.relpath(row['source'],root)
   if os.path.isabs(relative) or relative=='..' or relative.startswith('../'): continue
   current=root;safe=True
   for part in relative.split(os.sep):
    current=os.path.join(current,part)
    if stat.S_ISLNK(os.lstat(current).st_mode): safe=False;break
   if not safe: continue
  original=os.lstat(row['source'])
  if not stat.S_ISREG(original.st_mode) or original.st_size!=row['size']: continue
  key=(row['oid'],row['size']);template=verified.get(key)
  # Earlier accepted targets are private, unpublished clones. Reuse exact
  # verified bytes rather than re-reading every duplicate attachment/dataset.
  if clone(os.fsencode(template or row['source']),os.fsencode(target),1):
   code=ctypes.get_errno()
   if code in [errno.EXDEV,errno.EINVAL,errno.ENOTSUP,errno.ENOSYS]: break
   raise OSError(code,os.strerror(code),row['source'])
  info=os.lstat(target)
  if not stat.S_ISREG(info.st_mode) or info.st_size!=row['size']: continue
  if template:
   metrics['reusedFiles']+=1;metrics['reusedBytes']+=row['size']
  else:
   h=hashlib.new('sha256' if len(row['oid'])==64 else 'sha1')
   h.update(('blob '+str(row['size'])+'\0').encode());metrics['hashedFiles']+=1
   with open(target,'rb') as f:
    for chunk in iter(lambda:f.read(1048576),b''):
     h.update(chunk);metrics['hashedBytes']+=len(chunk)
   if h.hexdigest()!=row['oid']: continue
  os.chmod(target,0o755 if row['mode']=='100755' else 0o644)
  accepted.append(index);verified[key]=target;keep=True
 except OSError as error:
  if error.errno not in [errno.ENOENT,errno.ENOTDIR,errno.EACCES,errno.EPERM]: raise
 finally:
  if not keep:
   try: os.unlink(target)
   except FileNotFoundError: pass
print(json.dumps({'accepted':accepted,'metrics':metrics}))
`;
// A template is built once and then trusted by every worker clone, so its
// bytes are checked against the commit exactly once instead of 149k times per
// checkout. Mismatches reject the template rather than serving wrong content.
const verifyTemplateScript=String.raw`
import hashlib,json,os,sys
line_ending=len(sys.argv)>1 and sys.argv[1]=='line-ending'
rows=json.load(sys.stdin);bad=[];bytes_=0;converted=0
def digest(name,oid):
 h=hashlib.new('sha256' if len(oid)==64 else 'sha1')
 return h
def normalized(path,row,oid):
 # Git's text clean filter turns CRLF back into LF. When checkout legitimately
 # applied that conversion, the blob identity is defined over the normalized
 # bytes, so identity is checked there instead of by raw size.
 length=0;carry=b''
 with open(path,'rb') as f:
  for chunk in iter(lambda:f.read(1048576),b''):
   if carry:chunk=carry+chunk
   if chunk.endswith(b'\r'):carry=b'\r';chunk=chunk[:-1]
   else:carry=b''
   length+=len(chunk.replace(b'\r\n',b'\n'))
 if carry:length+=1
 h=hashlib.new('sha256' if len(oid)==64 else 'sha1');h.update(('blob '+str(length)+'\0').encode())
 carry=b''
 with open(path,'rb') as f:
  for chunk in iter(lambda:f.read(1048576),b''):
   if carry:chunk=carry+chunk
   if chunk.endswith(b'\r'):carry=b'\r';chunk=chunk[:-1]
   else:carry=b''
   h.update(chunk.replace(b'\r\n',b'\n'))
 if carry:h.update(carry)
 return h.hexdigest(),length
for row in rows:
 try:
  size=os.lstat(row['path']).st_size
 except OSError as error:
  bad.append({'file':row['file'],'reason':error.strerror});continue
 if size==row['size']:
  h=hashlib.new('sha256' if len(row['oid'])==64 else 'sha1')
  h.update(('blob '+str(row['size'])+'\0').encode())
  with open(row['path'],'rb') as f:
   for chunk in iter(lambda:f.read(1048576),b''):
    h.update(chunk);bytes_+=len(chunk)
  if h.hexdigest()!=row['oid']:bad.append({'file':row['file'],'reason':'content'})
 elif line_ending:
  oid,length=normalized(row['path'],row,row['oid'])
  bytes_+=length
  if oid!=row['oid']:bad.append({'file':row['file'],'reason':'content'})
  else:converted+=1
 else:
  bad.append({'file':row['file'],'reason':'size'})
print(json.dumps({'bad':bad,'verified':len(rows)-len(bad),'converted':converted,'verifiedBytes':bytes_}))
`;
export async function verifyTemplateFiles(root,rows,{signal,lineEndingConverted=false}={}){
 if(!rows.length)return {verified:0,verifiedBytes:0,bad:[]};
 const payload=rows.map(row=>({file:row.file,oid:row.oid,size:row.size,path:path.join(root,row.file)}));
 const operation=execute('/usr/bin/python3',['-c',verifyTemplateScript,...(lineEndingConverted?['line-ending']:[])],{signal,maxBuffer:16*1024*1024});
 const closed=new Promise(resolve=>operation.child.once('close',resolve));
 operation.child.stdin.on('error',()=>{});
 operation.child.stdin.end(JSON.stringify(payload));
 let result;
 try{result=JSON.parse((await operation).stdout);}finally{await closed;}
 return result;
}

export async function cloneVerifiedFiles(rows,{signal,onMetrics}={}){
 signal?.throwIfAborted();
 if(!rows.length)return [];
 if(process.platform==='darwin'){
  const operation=execute('/usr/bin/python3',['-c',verifiedCloneScript],{signal,maxBuffer:1024*1024});
  const closed=new Promise(resolve=>operation.child.once('close',resolve));
  operation.child.stdin.on('error',()=>{});operation.child.stdin.end(JSON.stringify(rows));
  let result;try{result=JSON.parse((await operation).stdout);}finally{await closed;}
  onMetrics?.(result.metrics);return result.accepted;
 }
 const {createReadStream}=await import('node:fs'),{createHash}=await import('node:crypto'),{chmod,rm}=await import('node:fs/promises');
 const accepted=[],verified=new Map(),metrics={hashedFiles:0,hashedBytes:0,reusedFiles:0,reusedBytes:0};
 for(const [index,row] of rows.entries()){
  try{
   signal?.throwIfAborted();
   if(row.sourceRoot){
    const relative=path.relative(row.sourceRoot,row.source);
    if(relative==='..'||relative.startsWith('../')||relative.startsWith('/'))continue;
    let current=row.sourceRoot,safe=true;
    for(const part of relative.split('/')){
     current+=(current.endsWith('/')?'':'/')+part;
     if((await lstat(current)).isSymbolicLink()){safe=false;break;}
    }
    if(!safe)continue;
   }
   const original=await lstat(row.source);
   if(!original.isFile()||original.size!==row.size)continue;
   const key=row.oid+':'+row.size,template=verified.get(key);
   await cloneFile(template||row.source,row.target,{signal});
   if(template){metrics.reusedFiles++;metrics.reusedBytes+=row.size;}
   else{
    const hash=createHash(row.oid.length===64?'sha256':'sha1').update(`blob ${row.size}\0`);metrics.hashedFiles++;
    for await(const chunk of createReadStream(row.target,{signal})){hash.update(chunk);metrics.hashedBytes+=chunk.length;}
    if(hash.digest('hex')!==row.oid){await rm(row.target,{force:true});continue;}
   }
   await chmod(row.target,row.mode==='100755'?0o755:0o644);accepted.push(index);verified.set(key,row.target);
  }catch(error){await rm(row.target,{force:true});if(['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code))continue;if(cloneUnsupported(error))break;throw error;}
 }
 onMetrics?.(metrics);return accepted;
}
