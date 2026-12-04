import {access,readFile,realpath,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
import {validateToolArguments} from './tool-arguments.js';

const string={type:'string'};
const tool=(name,description,properties,required)=>({type:'function',function:{name,description,
  parameters:{type:'object',properties,required,additionalProperties:false}}});
// Codex's patch grammar and plan statuses, transported through Chat Completions
// function arguments. The native freeform envelope is not supported by this API.
export const CODEX_PORTABLE_TOOLS=[
  tool('apply_patch','Edit files using the real Codex standalone apply_patch utility (no model engine). Pass the complete *** Begin Patch … *** End Patch text as patch. Supports Add/Update/Delete/Move, context hunks and exact native errors. No shell interpolation. Returns real exit status and persisted file hashes. running means poll the returned session; do not repeat the patch.',{patch:string},['patch']),
  tool('update_plan','Updates the task plan. Provide an optional explanation and a list of plan items, each with a step and status. At most one step can be in_progress at a time. This records execution progress, not task-tree edits or completion evidence.',{
    explanation:string,plan:{type:'array',items:{type:'object',additionalProperties:false,required:['step','status'],properties:{step:string,status:{type:'string',enum:['pending','in_progress','completed']}}}}
  },['plan']),
  tool('write_stdin','Send chars to a yielded command or poll with empty/omitted chars. session_id is the opaque sessionId returned by exec_command/apply_patch. Uses the existing pipe sessions, not a PTY. Commands requiring interactive stdin must start with keepStdinOpen:true. yield_time_ms only bounds this wait; there is no command lifetime limit. Use command_session for stop or EOF.',{
    session_id:string,chars:string,yield_time_ms:{type:'number',minimum:0,maximum:30000}
  },['session_id'])
];

// npm's JS launcher spawns the native binary with a fresh argv[0]. Patch mode
// must therefore invoke the installed native package directly. Keep patch text
// on stdin: passing it as a flag argument reintroduces E2BIG for large edits.
async function nativePatchExecutable(executable,cwd,environment){
  let selected=executable;
  if(!path.isAbsolute(selected)&&!selected.includes(path.sep)){
    selected=undefined;
    for(const directory of (environment.PATH||'').split(path.delimiter)){
      const candidate=path.resolve(directory||cwd,executable);
      try{await access(candidate,constants.X_OK);selected=candidate;break;}
      catch(error){if(!['ENOENT','ENOTDIR','EACCES'].includes(error.code))throw error;}
    }
    if(!selected)throw new Error('Codex executable is not available on the execution PATH');
  }
  const resolved=await realpath(path.resolve(cwd,selected));
  if(!resolved.endsWith('.js'))return resolved;
  const root=path.dirname(path.dirname(resolved));
  const metadata=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
  if(metadata.name!=='@openai/codex'||path.basename(resolved)!=='codex.js')
    throw new Error('Standalone patch requires the native Codex executable or the official npm launcher');
  const target={darwin:{arm64:'aarch64-apple-darwin',x64:'x86_64-apple-darwin'},
    linux:{arm64:'aarch64-unknown-linux-musl',x64:'x86_64-unknown-linux-musl'}}[process.platform]?.[process.arch];
  if(!target)throw new Error('Unsupported native Codex patch platform');
  const manifest=createRequire(resolved).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
  const native=path.join(path.dirname(manifest),'vendor',target,'bin','codex');
  await access(native,constants.X_OK);return native;
}

export function createCodexPortableTools({cwd,commands,codexExecutable,environment=process.env}){
  let plan=[];
  return {tools:CODEX_PORTABLE_TOOLS,async call(name,args){
    const spec=CODEX_PORTABLE_TOOLS.find(t=>t.function.name===name);
    if(!spec)throw new Error(`Unknown portable tool: ${name}`);
    validateToolArguments(spec.function.parameters,args);
    if(name==='update_plan'){
      if(args.plan.filter(row=>row.status==='in_progress').length>1)throw new Error('At most one step can be in_progress');
      plan=structuredClone(args.plan);
      return {ok:true,message:'Plan updated',plan:structuredClone(plan),...(args.explanation?{explanation:args.explanation}:{})};
    }
    if(name==='write_stdin')return commands.control({sessionId:args.session_id,
      action:args.chars?'write':'poll',...(args.chars?{input:args.chars}:{}),waitMs:args.yield_time_ms});
    const windows=process.platform==='win32';
    const executable=windows?codexExecutable:await nativePatchExecutable(codexExecutable,cwd,environment);
    const result=await commands.start('',{executable:{file:executable,
      args:windows?['--codex-run-as-apply-patch',args.patch]:[],...(!windows?{argv0:'apply_patch'}:{})},
      ...(!windows?{input:args.patch}:{}),yieldMs:10000});
    const changes=[];
    // Read back only files the utility actually reports writing. Failed native
    // patches retain their error/exit code and never gain a success receipt.
    if(result.ok&&!result.running)for(const match of result.stdout.matchAll(/^([AMD]) (.+)$/gm)){
      const file=path.resolve(cwd,match[2]);
      if(match[1]==='D'){
        let deleted=false;try{await stat(file);}catch(error){if(error.code==='ENOENT')deleted=true;else throw error;}
        changes.push({path:file,action:'delete',verified:deleted});
      }else{
        const bytes=await readFile(file);
        changes.push({path:file,action:match[1]==='A'?'add':'update',verified:true,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
      }
    }
    return {...result,implementation:'codex-standalone-apply-patch',changes,
      ...(!result.running&&changes.some(row=>!row.verified)?{ok:false,error:'Patch readback disagrees with the native receipt'}:{})};
  }};
}
