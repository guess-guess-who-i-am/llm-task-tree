import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../public/tree-presentation.js';

const source = await readFile(process.env.WORKSPACE_APP_SOURCE || new URL('../public/app.js', import.meta.url), 'utf8');
const declarations = [...source.matchAll(/^(?:async )?function (\w+)\(/gm)];
function install(context, name) {
  const index = declarations.findIndex(match => match[1] === name);
  assert.notEqual(index, -1, `function ${name} exists`);
  vm.runInContext(source.slice(declarations[index].index, declarations[index + 1]?.index ?? source.length), context);
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function navigation({ initialSubtree = false, delayChild = false, nested = false } = {}) {
  const mainResponse = deferred();
  const childResponse = deferred();
  const applied = [];
  const states = [];
  const requests = [];
  let currentUrl = `http://localhost/?tree=ctms${initialSubtree ? `&subtree=subtrees/${nested ? 'DEEP' : 'A'}.md` : ''}`;
  const childMarkdown = nested ? '> Fold root: DEEP\nCHILD' : 'CHILD';
  const stub = { id: 'A', subtreeFile: 'subtrees/A.md', folded: true };
  const context = vm.createContext({
    workspaceMode: 'main', activeSubtreePath: '', activeSubtreeFoldRoot: '', workspaceSwitchInFlight: false,
    backgroundTreeRenderBlocked: () => false, flushSubtreePresentationRender() {},
    dirty: false, saveInFlight: false, saveInFlightPromise: null, saveTimer: null, modelPanelLoading: false,
    // The poll wrapper holds its in-flight promise in this module-level binding;
    // a sandbox without it throws before the navigation guard is ever reached.
    treePollPromise: null, initialTreeLoading: false, polledTreeEtag: '', AbortSignal,
    viewTreeId: 'ctms', treeLoadSequence: 0, treeLoadController: null,
    treeMarkdownCache: new Map([['ctms', { markdown: 'MAIN-CACHED' }]]),
    offlineMode: false, workspaceSnapshots: [], nodes: [stub], edges: [], currentFocusId: '', nextFocusId: '', nextPlan: '',
    chainText: '', chainAutoAdvance: false, chainForceNext: '', chainRunStatus: '',
    lastLoadedMarkdown: 'MAIN-CACHED', lastSavedMarkdown: 'MAIN-CACHED', graphView: {}, selectedId: 'A',
    focusLensOpen: false, focusLensId: '', modelPanelNodeId: null, skillPanelNodeId: null, editNodeId: null, ioPreviewNodeId: null,
    AbortController, URL, Date, structuredClone, console, TaskTreePresentation:globalThis.TaskTreePresentation,
    window: { location: { get href() { return currentUrl; } }, history: { replaceState(_state, _title, url) { currentUrl = String(url); } } },
    els: { graphPane: { setAttribute() {} }, workspaceSwitchStatus: {}, workspaceBannerExitBtn: { focus() {} },
      nodesLayer: { querySelector: () => null }, workspaceBannerEnterBtn: { focus() {} } },
    CSS: { escape: value => value }, closeFocusLens() {},
    fetch: async (url,options) => { requests.push(url);
      if(options?.cache==='no-store'&&context.workspaceSwitchInFlight){const parent=context.workspaceSnapshots.at(-1);return {ok:true,status:200,headers:{get:()=>''},json:async()=>({markdown:parent?.lastSavedMarkdown||parent?.lastLoadedMarkdown||'MAIN-CACHED'})};}
      return String(url).startsWith('/api/subtree-file')
      ? nested && new URL(url,'http://localhost').searchParams.get('path') === 'subtrees/A.md'
        ? {ok:true,status:200,headers:{get:()=>''},json:async()=>({markdown:'PARENT'})}
        : childResponse.promise : mainResponse.promise; },
    treeApiUrl: url => url, loadTreeRegistryState: async () => {},
    loadFromMarkdown: markdown => { applied.push(markdown); context.lastLoadedMarkdown = markdown; context.lastSavedMarkdown = markdown;
      if(markdown==='PARENT'||markdown==='PARENT-SAVED')context.nodes=[{id:'A'},{id:'DEEP',title:'深层专题',folded:true,subtreeFile:'subtrees/DEEP.md'}]; },
    parseMarkdown: markdown => ({ nodes: markdown.startsWith('MAIN') ? [stub]
      : markdown==='PARENT' ? [{id:'A'}, {id:'DEEP',title:'深层专题',folded:true,subtreeFile:'subtrees/DEEP.md'}]
      : [{ id: 'OTHER' }, { id: 'DEEP', title: '深层专题' }], edges: [] }),
    toMarkdown: () => 'MAIN-CACHED', setSaveState: state => states.push(state),
    renderTreeSwitcher() {}, renderWorkspaceBanner() {}, renderTree() {}, fitGraphToViewport() {},
    loadVersions: async () => {}, loadModelAgents: async () => {}, loadKnowledgeConfig: async () => {},
    loadServerFeatures: async () => {}, loadMaintenanceStatus: async () => {},
    flowViewApi: null, isViewingActiveMethodTree: () => false, isNodeFolded: node => node.folded,
    maybeOpenDailyProjectOverview() {}, animateWorkspaceChange: async (_direction, update) => update(),
    writeCurrentVersionSnapshot: async () => {},
    document: { addEventListener() {} }
  });
  for (const name of ['switchWorkspace', 'resolveSubtreeWorkspace', 'enterSubtreeWorkspace', 'exitSubtreeWorkspace', 'findSubtreeWorkspaceRoute', 'loadTree', 'pollTreeChanges', 'pollTreeChangesOnce']) install(context, name);
  if (!delayChild) childResponse.resolve({ ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ markdown: childMarkdown }) });
  return { context, stub, applied, states, requests, currentUrl: () => currentUrl,
    releaseMain: () => mainResponse.resolve({ ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ markdown: 'MAIN-NEW' }) }),
    releaseChild: () => childResponse.resolve({ ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ markdown: childMarkdown }) }) };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

for (const initialSubtree of [true, false]) {
  test(`late cached main response cannot replace ${initialSubtree ? 'URL-initialized' : 'manually entered'} subtree`, async () => {
    const n = await navigation({ initialSubtree });
    const loading = n.context.loadTree({ registryLoaded: true });
    await flush();
    if (initialSubtree) { n.releaseMain(); await loading; }
    else { await loading; await n.context.enterSubtreeWorkspace(n.stub); }
    assert.equal(n.context.workspaceMode, 'subtree');
    assert.equal(n.applied.at(-1), 'CHILD');
    n.releaseMain(); await flush();
    assert.equal(n.applied.at(-1), 'CHILD', 'late response must not replace the child canvas');
    assert.equal(new URL(n.currentUrl()).searchParams.get('subtree'), 'subtrees/A.md');
  });
}

test('late main response is ignored while child is still loading and workspace mode remains main', async () => {
  const n = await navigation({ delayChild: true });
  await n.context.loadTree({ registryLoaded: true });
  const entering = n.context.enterSubtreeWorkspace(n.stub);
  assert.equal(n.context.workspaceSwitchInFlight, true);
  assert.equal(n.context.workspaceMode, 'main');
  n.releaseMain(); await flush();
  assert.deepEqual(n.applied, ['MAIN-CACHED'], 'switching must invalidate the pending main load before child arrival');
  n.releaseChild(); await entering;
  assert.equal(n.applied.at(-1), 'CHILD');
});

test('polling neither starts nor applies a main refresh during workspace navigation', async () => {
  const n = await navigation({ delayChild: true });
  const pendingPoll = n.context.pollTreeChanges();
  const entering = n.context.enterSubtreeWorkspace(n.stub);
  const requestCount = n.requests.length;
  const duringSwitchPoll = n.context.pollTreeChanges();
  assert.equal(n.requests.length, requestCount, 'no poll request during a workspace switch');
  n.releaseMain(); await Promise.all([pendingPoll, duringSwitchPoll]);
  assert.deepEqual(n.applied, [], 'poll initiated before switch cannot apply during child loading');
  n.releaseChild(); await entering;
  assert.equal(n.applied.at(-1), 'CHILD');
});

test('unchanged main workspace still receives its latest cached refresh', async () => {
  const n = await navigation();
  await n.context.loadTree({ registryLoaded: true });
  n.releaseMain(); await flush();
  assert.deepEqual(n.applied, ['MAIN-CACHED', 'MAIN-NEW']);
});

 test('nested subtree URL reconstructs intermediate parents for stepwise return', async () => {
  const n = await navigation({ initialSubtree: true, nested: true });
  const loading = n.context.loadTree({ registryLoaded: true });
  await flush(); n.releaseMain(); await loading; await flush();
  assert.equal(n.context.workspaceMode, 'subtree');
  assert.equal(n.context.activeSubtreePath, 'subtrees/DEEP.md');
  assert.equal(n.context.activeSubtreeFoldRoot, 'DEEP');
  assert.equal(n.applied.at(-1), '> Fold root: DEEP\nCHILD');
  assert.equal(n.context.workspaceSnapshots[0].lastLoadedMarkdown, 'MAIN-NEW');
  assert.equal(n.requests.filter(url => String(url).startsWith('/api/subtree-file')).length, 2, 'read requested leaf and actual parent once');
  await n.context.exitSubtreeWorkspace();
  assert.equal(n.context.workspaceMode, 'subtree');
  assert.equal(n.context.activeSubtreePath, 'subtrees/A.md');
  assert.equal(n.context.lastLoadedMarkdown, 'PARENT');
  await n.context.exitSubtreeWorkspace();
  assert.equal(n.context.workspaceMode, 'main');
  assert.equal(n.context.lastLoadedMarkdown, 'MAIN-NEW');
  assert.equal(n.context.nodes[0].id, 'A');
  assert.equal(new URL(n.currentUrl()).searchParams.has('subtree'), false);
 });

test('return from a third-level workspace restores the direct parent before the root', async () => {
  const n = await navigation();
  await n.context.enterSubtreeWorkspace(n.stub);
  n.context.nodes = [{id:'A',title:'中层'}, {id:'DEEP',folded:true,subtreeFile:'subtrees/DEEP.md'}];
  n.context.selectedId = 'DEEP';
  n.context.currentFocusId = 'A';
  n.context.nextFocusId = 'DEEP';
  n.context.graphView.x = 123;
  n.context.lastSavedMarkdown = 'PARENT-SAVED';
  await n.context.enterSubtreeWorkspace(n.context.nodes[1], {prefetchedMarkdown:'DEEP'});
  await n.context.exitSubtreeWorkspace();
  assert.equal(n.context.workspaceMode, 'subtree');
  assert.equal(n.context.activeSubtreePath, 'subtrees/A.md');
  assert.equal(n.context.activeSubtreeFoldRoot, 'A');
  assert.equal(n.context.nodes[1].id, 'DEEP');
  assert.equal(n.context.selectedId, 'DEEP');
  assert.equal(n.context.currentFocusId, 'A');
  assert.equal(n.context.nextFocusId, 'DEEP');
  assert.equal(n.context.graphView.x, 123);
  assert.equal(n.context.lastSavedMarkdown, 'PARENT-SAVED');
  assert.equal(new URL(n.currentUrl()).searchParams.get('subtree'), 'subtrees/A.md');
  await n.context.exitSubtreeWorkspace();
  assert.equal(n.context.workspaceMode, 'main');
  assert.equal(n.context.activeSubtreePath, '');
  assert.equal(n.context.nodes[0].id, 'A');
  assert.equal(new URL(n.currentUrl()).searchParams.has('subtree'), false);
});

test('a failed nested entry leaves the parent return chain unchanged', async () => {
  const n = await navigation();
  await n.context.enterSubtreeWorkspace(n.stub);
  n.context.fetch = async () => ({ok:false,status:404,json:async()=>({error:'missing'})});
  await assert.rejects(n.context.enterSubtreeWorkspace({id:'MISSING',folded:true,subtreeFile:'subtrees/missing.md'}), /不存在/);
  assert.equal(n.context.activeSubtreePath, 'subtrees/A.md');
  assert.equal(n.context.workspaceSwitchInFlight, false);
  await n.context.exitSubtreeWorkspace();
  assert.equal(n.context.workspaceMode, 'main');
  assert.equal(new URL(n.currentUrl()).searchParams.has('subtree'), false);
});

test('switching named trees clears every nested parent and preserves the new tree URL', async () => {
  const n = await navigation();
  install(n.context,'switchViewedTree');
  n.context.restoreDirectRunConversations=async()=>{};
  n.context.renderDirectRunDialog=()=>{};
  await n.context.enterSubtreeWorkspace(n.stub);
  await n.context.enterSubtreeWorkspace({id:'DEEP',folded:true,subtreeFile:'subtrees/DEEP.md'},{prefetchedMarkdown:'DEEP'});
  n.releaseMain();
  await n.context.switchViewedTree('other');
  assert.equal(n.context.workspaceMode,'main');
  assert.equal(n.context.workspaceSnapshots.length,0);
  assert.equal(n.context.viewTreeId,'other');
  assert.equal(new URL(n.currentUrl()).searchParams.get('tree'),'other');
  assert.equal(new URL(n.currentUrl()).searchParams.has('subtree'),false);
});

test('direct-link ancestry follows real links, tolerates unrelated missing files and stops cycles', async () => {
  const n = await navigation();
  const link=(id)=>({id,folded:true,subtreeFile:`subtrees/${id}.md`});
  n.context.parseMarkdown=markdown=>({nodes:markdown==='MAIN'?[link('MISSING'),link('A')]
    :markdown==='A'?[link('A'),link('B')]:[link('A'),link('TARGET')]});
  n.context.fetch=async url=>{
    const path=new URL(url,'http://localhost').searchParams.get('path');
    return path.includes('MISSING')?{ok:false,json:async()=>({error:'不存在'})}
      :{ok:true,json:async()=>({markdown:path.includes('/A.')?'A':'B'})};
  };
  const route=await n.context.findSubtreeWorkspaceRoute('MAIN','subtrees/TARGET.md','TARGET');
  assert.deepEqual(Array.from(route,e=>e.node.id),['A','B','TARGET']);
  await assert.rejects(n.context.findSubtreeWorkspaceRoute('MAIN','subtrees/UNLINKED.md','UNLINKED'),/无法确认.*MISSING/);
});
