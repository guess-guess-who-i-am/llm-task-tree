import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('project navigation carries pending revision and keeps a visible warning until verified current', async () => {
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function projectRuntimeUrl('), 'the real navigation consumer must preserve update status');
  const functions = source.slice(source.indexOf('function projectRuntimeUrl('), source.indexOf('async function probeBackendConnection('));
  const nodes = new Map();
  let refreshedUrl;
  const context = vm.createContext({URL, window:{location:{href:'http://localhost:5453/'}},
    document:{getElementById:id => nodes.get(id), createElement:() => ({setAttribute(){}, remove(){nodes.delete(this.id);}}),
      body:{append:element => nodes.set(element.id, element)}},
    history:{replaceState:(_, __, url) => {refreshedUrl=url;}}});
  vm.runInContext(functions, context);
  const pendingUrl = context.projectRuntimeUrl({url:'http://localhost:5453/', updatePending:true, desiredRevision:'expected'});
  assert.equal(new URL(pendingUrl).searchParams.get('expectedRuntimeRevision'), 'expected');
  context.window.location.href = pendingUrl;
  context.renderRuntimeUpdateStatus({runtimeRevision:'old'});
  assert.match(nodes.get('runtimeUpdateWarning').textContent, /未生效/);
  assert.match(nodes.get('runtimeUpdateWarning').textContent, /保留/);
  context.renderRuntimeUpdateStatus({runtimeRevision:'expected'});
  assert.equal(nodes.size, 0);
  assert.equal(new URL(refreshedUrl).searchParams.has('expectedRuntimeRevision'), false);
  context.window.location.href = 'http://localhost:5453/';
  context.renderRuntimeUpdateStatus({runtimeRevision:'old-stamped-build', updatePending:true});
  assert.match(nodes.get('runtimeUpdateWarning')?.textContent || '', /未生效/,
    'embedded project response must carry pending status even without a navigation query');
  context.renderRuntimeUpdateStatus({});
  assert.match(nodes.get('runtimeUpdateWarning').textContent, /无法核对/);
  const unknownUrl = context.projectRuntimeUrl({url:'http://localhost:5453/', updatePending:true, desiredRevision:null});
  assert.equal(new URL(unknownUrl).searchParams.get('runtimeUpdatePending'), '1');
  context.window.location.href = unknownUrl;
  context.renderRuntimeUpdateStatus({runtimeRevision:'old-stamped-build'});
  assert.match(nodes.get('runtimeUpdateWarning')?.textContent || '', /无法核对/,
    'an unknown target revision must not turn a stamped legacy runtime into verified current');
  context.renderRuntimeUpdateStatus({runtimeRevision:'verified', desiredRevision:'verified', updatePending:false});
  assert.equal(nodes.size, 0);
  assert.equal(new URL(refreshedUrl).searchParams.has('runtimeUpdatePending'), false);
  assert.match(source, /renderRuntimeUpdateStatus\(project\)/);
  assert.match(source, /window\.location\.href = projectRuntimeUrl\(payload\)/);
});
