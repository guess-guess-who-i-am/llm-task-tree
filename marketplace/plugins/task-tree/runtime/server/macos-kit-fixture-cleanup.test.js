import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function cleanup({bootoutFails=false}={}){
  const source=await readFile(new URL('../scripts/test-macos-kit.mjs',import.meta.url),'utf8');
  const body=source.slice(source.lastIndexOf('} finally {')+'} finally {'.length,source.lastIndexOf('}'));
  const calls=[],removed=[],temp='/tmp/owned-macos-kit-fixture',project=path.join(temp,'project'),finderProject=path.join(temp,'finder-project');
  const registered=new Set([project,finderProject].map(root=>'gui/501/local.task-tree.project-'+createHash('sha256').update(root).digest('hex').slice(0,16)));
  const initial=[...registered];
  const run=async(command,args)=>{
    calls.push([command,...args]);
    if(args[0]==='bootout'){
      if(bootoutFails&&args[1]===initial[0])return {code:1,stderr:'fixture bootout denied'};
      registered.delete(args[1]);return {code:0};
    }
    return {code:registered.has(args[1])?0:1};
  };
  let error;
  try{await new AsyncFunction('port','fetch','rm','temp','project','finderProject','run','path','os','createHash','process','assert',body)(
    0,async()=>{},async file=>removed.push(file),temp,project,finderProject,run,path,{homedir:()=>'/fixture-home'},createHash,{getuid:()=>501},assert);
  }catch(e){error=e;}
  return {calls,removed,temp,initial,registered,error};
}

test('kit fixture cleanup unregisters both owned services even when setup failed before port discovery',async()=>{
  const result=await cleanup();
  assert.ifError(result.error);
  assert.deepEqual(result.calls.filter(x=>x[1]==='bootout').map(x=>x[2]).sort(),result.initial.sort());
  assert.equal(result.registered.size,0);
  assert.equal(result.removed.at(-1),result.temp,'services must be removed before the fixture directory');
});

test('failed service cleanup preserves fixture evidence and still attempts the other owned service',async()=>{
  const result=await cleanup({bootoutFails:true});
  assert.ok(result.error,'failed bootout must be reported');
  assert.equal(result.calls.filter(x=>x[1]==='bootout').length,2);
  assert.ok(!result.removed.includes(result.temp),'a live service must not be left pointing at a deleted fixture');
});
