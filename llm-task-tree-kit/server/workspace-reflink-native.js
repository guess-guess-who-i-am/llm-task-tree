import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile);

// One helper and one ACL query per bounded batch, rather than four subprocesses
// per asset. Attribute values are never read; exact content and metadata still
// have to match before an atomic file replacement. Workspace leases are owned
// by the caller. No directories or Git metadata are moved.
const script=String.raw`
import ctypes,errno,hashlib,json,os,re,signal,stat,struct,subprocess,sys,uuid
rows=json.load(sys.stdin)
result={"checkedFiles":0,"deduplicatedFiles":0,"sharedFileBytes":0,"cache":[]}
lib=ctypes.CDLL("/usr/lib/libSystem.B.dylib",use_errno=True)
clone=lib.clonefile
clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint]
clone.restype=ctypes.c_int
def stopped(*args): raise KeyboardInterrupt()
signal.signal(signal.SIGTERM,stopped)
def stamp(s):
 return ':'.join(str(x) for x in [s.st_dev,s.st_ino,s.st_size,s.st_mode,s.st_uid,s.st_gid,s.st_mtime_ns,s.st_ctime_ns])
def info(p):
 try: return os.lstat(p)
 except (FileNotFoundError,NotADirectoryError): return None
listxattr=lib.listxattr
listxattr.argtypes=[ctypes.c_char_p,ctypes.c_void_p,ctypes.c_size_t,ctypes.c_int]
listxattr.restype=ctypes.c_ssize_t
def attributes(p):
 size=listxattr(os.fsencode(p),None,0,1)
 if size<0: raise OSError(ctypes.get_errno(),os.strerror(ctypes.get_errno()),p)
 if not size: return set()
 buf=ctypes.create_string_buffer(size)
 used=listxattr(os.fsencode(p),buf,size,1)
 if used<0: raise OSError(ctypes.get_errno(),os.strerror(ctypes.get_errno()),p)
 return set(buf.raw[:used].split(b'\0'))-{b''}
def digest(p):
 h=hashlib.sha256()
 with open(p,'rb') as f:
  for b in iter(lambda:f.read(1048576),b''): h.update(b)
 return h.digest()
# APFS exposes shared clone identities and private bytes without reading data.
# Check the returned mask: other filesystems may not implement these attributes.
class Attr(ctypes.Structure):
 _fields_=[('bitmapcount',ctypes.c_ushort),('reserved',ctypes.c_ushort)]+[(n,ctypes.c_uint) for n in ['commonattr','volattr','dirattr','fileattr','forkattr']]
cloneattrs=Attr(5,0,0x80000000,0,0,0,0x1108)
def allocation(p):
 buf=ctypes.create_string_buffer(128)
 if lib.getattrlist(os.fsencode(p),ctypes.byref(cloneattrs),buf,128,0x20):return None
 if struct.unpack_from('I',buf.raw)[0]!=44 or struct.unpack_from('I',buf.raw,20)[0]&0x1108!=0x1108:return None
 return struct.unpack_from('<QQI',buf.raw,24)
# Normal files share one ACL query; inspect individual pairs only when needed.
acl=subprocess.run(['/bin/ls','-lde']+[p for r in rows for p in [r['target'],r['source']]],capture_output=True,text=True)
if acl.returncode==0:
 for r in rows:
  target,source=r['target'],r['source']
  pending=os.path.join(os.path.dirname(target),'.task-tree-reflink-'+str(uuid.uuid4()))
  result['checkedFiles']+=1
  try:
   before,original=info(target),info(source)
   if before is None or original is None or stamp(before)!=r['before'] or stamp(original)!=r['original']: continue
   if not stat.S_ISREG(before.st_mode) or not stat.S_ISREG(original.st_mode) or before.st_nlink!=1 or before.st_uid!=os.getuid(): continue
   targetalloc,sourcealloc=allocation(target),allocation(source)
   if targetalloc and sourcealloc and targetalloc[0]==0 and sourcealloc[0]==0 and targetalloc[1]!=0 and targetalloc[1]==sourcealloc[1]:
    result['cache'].append({'target':target,'stamp':r['before']+':'+r['original']});continue
   if re.search(r'^\S*\+',acl.stdout,re.M):
    pair=subprocess.run(['/bin/ls','-lde',target,source],capture_output=True,text=True)
    if pair.returncode or re.search(r'^\S*\+',pair.stdout,re.M):
     result['cache'].append({'target':target,'stamp':r['before']+':'+r['original']});continue
   attrs=attributes(target)|attributes(source)
   if attrs-{b'com.apple.provenance'}:
    result['cache'].append({'target':target,'stamp':r['before']+':'+r['original']});continue
   if digest(target)!=digest(source):
    result['cache'].append({'target':target,'stamp':r['before']+':'+r['original']});continue
   if clone(os.fsencode(source),os.fsencode(pending),1):
    code=ctypes.get_errno()
    if code in [errno.EXDEV,errno.EINVAL,errno.ENOTSUP,errno.ENOSYS]:
     result['reason']='reflink-unsupported';break
    raise OSError(code,os.strerror(code),target)
   os.chown(pending,before.st_uid,before.st_gid)
   os.chmod(pending,stat.S_IMODE(before.st_mode))
   os.utime(pending,ns=(before.st_atime_ns,before.st_mtime_ns))
   current,upstream=info(target),info(source)
   if current is None or upstream is None or stamp(current)!=r['before'] or stamp(upstream)!=r['original']: continue
   os.replace(pending,target)
   result['deduplicatedFiles']+=1;result['sharedFileBytes']+=before.st_size
   result['cache'].append({'target':target,'stamp':stamp(os.lstat(target))+':'+r['original']})
  except OSError as error:
   current,upstream=info(target),info(source)
   if current is None or upstream is None or stamp(current)!=r['before'] or stamp(upstream)!=r['original']: continue
   if error.errno not in [errno.ENOENT,errno.EACCES,errno.EPERM]: raise
  finally:
   try: os.unlink(pending)
   except FileNotFoundError: pass
elif acl.returncode not in [0,1]:
 raise RuntimeError('ACL query failed: '+acl.stderr)
print(json.dumps(result))
`;

// Linux's kernel compares and shares a range atomically. It leaves the
// destination inode, ownership, permissions and extended attributes intact.
// Use the UAPI layout from linux/fs.h (24-byte header + 32-byte destination).
const linuxScript=String.raw`
import errno,fcntl,json,os,stat,struct,sys
rows=json.load(sys.stdin)
result={'checkedFiles':0,'deduplicatedFiles':0,'sharedFileBytes':0,'cache':[]}
unsupported={errno.EXDEV,errno.ENOTTY,errno.ENOSYS,errno.EOPNOTSUPP}
unavailable={errno.ENOENT,errno.ENOTDIR,errno.ELOOP,errno.EACCES,errno.EPERM,errno.ETXTBSY,errno.EROFS}
def stamp(s):
 return ':'.join(str(x) for x in [s.st_dev,s.st_ino,s.st_size,s.st_mode,s.st_uid,s.st_gid,s.st_mtime_ns,s.st_ctime_ns])
for row in rows:
 target,source=row['target'],row['source']
 a=b=None
 shared=0
 result['checkedFiles']+=1
 try:
  flags=os.O_NOFOLLOW|os.O_NONBLOCK
  a=os.open(source,os.O_RDONLY|flags);b=os.open(target,os.O_RDWR|flags)
  origin,before=os.fstat(a),os.fstat(b)
  if (stamp(origin)!=row['original'] or stamp(before)!=row['before'] or
      not stat.S_ISREG(origin.st_mode) or not stat.S_ISREG(before.st_mode) or
      before.st_nlink!=1 or before.st_uid!=os.getuid() or origin.st_dev!=before.st_dev or
      (origin.st_dev,origin.st_ino)==(before.st_dev,before.st_ino)):continue
  size=before.st_size
  while shared<size:
   count=min(16*1024*1024,size-shared)
   payload=bytearray(struct.pack('=QQHHIqQQiI',shared,count,1,0,0,b,shared,0,0,0))
   fcntl.ioctl(a,0xc0189436,payload,True)
   done,status=struct.unpack_from('=Qi',payload,40)
   if status<0:
    code=-status
    # A sub-block EOF tail can be left unshared on some filesystems.
    if code==errno.EINVAL:break
    raise OSError(code,os.strerror(code))
   if status!=0 or not 0<done<=count:break
   shared+=done
  if stamp(os.fstat(a))==row['original'] and stamp(os.fstat(b))==row['before']:
   result['cache'].append({'target':target,'stamp':row['before']+':'+row['original']})
 except OSError as error:
  if error.errno in unsupported:
   result['reason']='reflink-unsupported';break
  if error.errno not in unavailable and error.errno!=errno.EINVAL:raise
 finally:
  if a is not None:os.close(a)
  if b is not None:os.close(b)
  if shared:
   result['deduplicatedFiles']+=1;result['sharedFileBytes']+=shared
print(json.dumps(result))
`;

export async function shareNativeBatch(rows,{signal}={}){
 const operation=execute('/usr/bin/python3',['-c',process.platform==='linux'?linuxScript:script],{signal,maxBuffer:1024*1024});
 operation.child.stdin.on('error',()=>{});
 operation.child.stdin.end(JSON.stringify(rows));
 const {stdout}=await operation;
 return JSON.parse(stdout);
}
