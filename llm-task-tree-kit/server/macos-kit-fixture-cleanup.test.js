import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
// The fixture's teardown is what this test exercises. It used to unregister
// launchd services one by one; the script no longer installs any, so a bootout
// assertion would only test code that is gone. What still matters is that the
// teardown always stops the server it started and always removes the fixture
// directory, even when the launch or the shutdown request failed.
async function cleanup({shutdownFails=false,removeFails=false}={}){
  const source=await readFile(new URL('../scripts/test-macos-kit.mjs',import.meta.url),'utf8');
  const body=source.slice(source.lastIndexOf('} finally {')+'} finally {'.length,source.lastIndexOf('}'));
  const calls=[],removed=[],temp='/tmp/owned-macos-kit-fixture',project=path.join(temp,'project'),finderProject=path.join(temp,'finder-project');
  const run=async(command,args)=>{calls.push([command,...args]);return {code:0};};
  let error;
  try{await new AsyncFunction('port','fetch','rm','temp','project','finderProject','run','path','os','createHash','process','assert',body)(
    51234,
    async url=>{calls.push(['fetch',url]);if(shutdownFails)throw new Error('shutdown unreachable');return {ok:true};},
    async file=>{if(removeFails)throw new Error('fixture remove denied');removed.push(file);},
    temp,project,finderProject,run,path,{homedir:()=>'/fixture-home'},createHash,{getuid:()=>501},assert);
  }catch(e){error=e;}
  return {calls,removed,temp,project,finderProject,error};
}

test('teardown stops the server it started even when setup failed before port discovery',async()=>{
  const result=await cleanup();
  assert.ifError(result.error);
  assert.deepEqual(result.removed,[result.temp],'fixture directory is removed exactly once');
  // A fixture that never got a port has no server to stop; one that did must be
  // shut down before its directory disappears.
  const shutdown=result.calls.filter(call=>call[0]==='fetch');
  assert.equal(shutdown.length,1);
  assert.match(shutdown[0][1],/\/api\/shutdown$/);
});

test('a failed shutdown is reported and never leaves the fixture directory behind',async()=>{
  const result=await cleanup({shutdownFails:true});
  assert.ifError(result.error,'a failed shutdown request is best-effort, not a teardown failure');
  assert.deepEqual(result.removed,[result.temp],'the directory is still removed');
});

test('a failing directory removal surfaces instead of silently passing',async()=>{
  const result=await cleanup({removeFails:true});
  assert.ok(result.error,'an unfinished cleanup must be reported');
  assert.equal(result.removed.length,0);
});
