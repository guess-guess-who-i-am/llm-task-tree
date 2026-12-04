import {createHash} from 'node:crypto';
import {lstat,open,readFile,rename,rm} from 'node:fs/promises';
import path from 'node:path';

const invalid=()=>Object.assign(new Error('共享检出索引与已验证文件不一致'),{code:'CHECKOUT_INDEX_INVALID'});
const uint32=value=>Number(BigInt.asUintN(32,BigInt(value)));

// Only for an unpublished checkout populated by cloneVerifiedFiles. Git's
// documented v2 index stores a content identity and an independent stat cache.
// The clones already passed exact blob verification; fill their actual stats
// instead of making `update-index --refresh` hash every byte a second time.
// No assume-valid/skip-worktree flags, file timestamps, or Git configuration
// are changed. In particular, keep Git's normal racy-timestamp detection.
// Format: git/git Documentation/gitformat-index.adoc; statinfo.c.
export async function cacheVerifiedCheckoutStats(target,shared,command){
 const location=String(await command(target,['rev-parse','--git-path','index'])).trim();
 const index=path.resolve(target,location),lock=index+'.lock';
 const handle=await open(lock,'wx',0o600);
 let installed=false;
 try{
  const bytes=await readFile(index),oidBytes=shared.values().next().value.oid.length/2;
  const algorithm=oidBytes===32?'sha256':'sha1',end=bytes.length-oidBytes;
  if(end<12||bytes.toString('ascii',0,4)!=='DIRC'||bytes.readUInt32BE(4)!==2
   ||!createHash(algorithm).update(bytes.subarray(0,end)).digest().equals(bytes.subarray(end)))throw invalid();
  let offset=12,matched=0;
  const count=bytes.readUInt32BE(8),header=42+oidBytes;
  for(let entry=0;entry<count;entry++){
   if(offset+header>=end)throw invalid();
   const flags=bytes.readUInt16BE(offset+40+oidBytes);
   if(flags&0xf000)throw invalid();
   const nameStart=offset+header,nameEnd=bytes.indexOf(0,nameStart);
   if(nameEnd<nameStart||nameEnd>=end||(flags&0x0fff)!==Math.min(nameEnd-nameStart,0x0fff))throw invalid();
   const file=bytes.toString('utf8',nameStart,nameEnd),row=shared.get(file);
   if(row){
    if(!/^100(?:644|755)$/.test(row.mode)||bytes.readUInt32BE(offset+24)!==parseInt(row.mode,8)
     ||bytes.toString('hex',offset+40,offset+40+oidBytes)!==row.oid)throw invalid();
    const info=await lstat(path.join(target,file),{bigint:true});
    if(!info.isFile()||info.ino!==BigInt(row.inode)||info.dev!==BigInt(row.device)||info.size!==BigInt(row.size))throw invalid();
    const size=uint32(info.size)|| (info.size?0x80000000:0);
    const fields=[info.ctimeNs/1000000000n,info.ctimeNs%1000000000n,info.mtimeNs/1000000000n,info.mtimeNs%1000000000n,
     info.dev,info.ino,parseInt(row.mode,8),info.uid,info.gid,size];
    fields.forEach((value,i)=>bytes.writeUInt32BE(uint32(value),offset+i*4));matched++;
   }
   offset+=Math.ceil((nameEnd-offset+1)/8)*8;
  }
  if(matched!==shared.size||offset>end)throw invalid();
  // Preserve optional extensions (paths/OIDs/offsets did not change); reject
  // required extensions such as split-index, which this fresh index forbids.
  while(offset<end){
   if(offset+8>end||bytes[offset]<65||bytes[offset]>90)throw invalid();
   offset+=8+bytes.readUInt32BE(offset+4);
  }
  if(offset!==end)throw invalid();
  createHash(algorithm).update(bytes.subarray(0,end)).digest().copy(bytes,end);
  await handle.writeFile(bytes);await handle.close();await rename(lock,index);installed=true;
 }finally{await handle.close();if(!installed)await rm(lock,{force:true});}
}
