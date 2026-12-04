import {TEXT_WINDOW_PROPERTIES} from './text-window.js';

// Known independent files share one read wave. Ordering is explicit; each real
// read still passes through executeTool, including path checks and Hooks.
export const ORDERED_READ_TOOL={type:'function',function:{name:'read_files',
 description:'Read known files in one model call. Default mode=parallel: independent files run concurrently, identical path/window entries share one actual read within this batch. Results retain input order; duplicate entries have reusedFrom, a zero-based index into results pointing to the first receipt, without repeating its result body. mode=ordered: strictly read A before B inside the host when a protocol requires that order; repeated entries are reread. Example independent: {"files":[{"path":"A.md"},{"path":"B.md"}]}. Example required order: {"mode":"ordered","files":[{"path":"A.md"},{"path":"B.md"}]}. Every actual child uses read_file with its normal path checks, Hooks and lossless window/nextRead. Failures do not hide successful siblings. No cross-batch caching: later calls reread current files. Do not guess filenames or read unrelated files. Use read_file if the next path depends on prior content.',
 parameters:{type:'object',additionalProperties:false,required:['files'],properties:{mode:{type:'string',enum:['parallel','ordered'],description:'Default parallel for independent files; ordered only for required sequencing.'},files:{type:'array',minItems:1,items:{type:'object',additionalProperties:false,required:['path'],properties:{path:{type:'string',minLength:1},...TEXT_WINDOW_PROPERTIES}}}}}
}};
export function orderedReadCalls(parentId,files){
 return files.map((args,index)=>({id:`${parentId}:read-${index+1}`,type:'function',function:{name:'read_file',arguments:JSON.stringify(args)}}));
}

export function uniqueFileReads(calls){
 const seen=new Map(),unique=[],indices=[];
 for(const call of calls){
  const args=JSON.parse(call.function.arguments);
  const key=JSON.stringify([args.path,args.offset??null,args.limit??null,args.column??null]);
  if(!seen.has(key)){seen.set(key,unique.length);unique.push(call);}
  indices.push(seen.get(key));
 }
 return {unique,indices};
}
