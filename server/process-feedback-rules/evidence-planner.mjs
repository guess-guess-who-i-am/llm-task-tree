// Plan-and-Act §3.3 (https://arxiv.org/abs/2503.09572; local v3 text:
// research/field-2026/trajectories/sources/plan-and-act-content.txt).
// The paper's Planner re-generates a plan from the current environment, prior
// plan and actions after each executor step, carrying relevant discoveries
// forward. Here the existing state tree supplies version IDs and the executor
// supplies structured observations. A deterministic rule updates one short-term
// intent; it does not reproduce the trained planner, synthesize task subgoals,
// or predict benefit. The caller keeps the full user goal and owns admission,
// budget/stop rules and independent acceptance.

const versionKnown = id => typeof id === 'string' && id.length > 0;
const validIndex = index => Number.isSafeInteger(index) && index >= 0;
const guidance = (phase, reason, evidenceStep, nextIntent) => ({phase, reason, evidenceStep, nextIntent});
const verify = (reason, step) => guidance('verify', reason, step, 'verify');

// Only public goal paths and actually observed test actions identify a suite.
// Never inspect task.check, private acceptance files, or reference patches.
export function publicCompletionEvidence({goal, records=[], currentState=records.at(-1)?.stateAfter,
  lastChange=records.findLastIndex(e=>e.changes?.length)}={}) {
  const safe = p => typeof p==='string' && !p.startsWith('/') && !p.split('/').includes('..');
  const paths = [...new Set([
    ...(String(goal).match(/[\w./-]+\.(?:mjs|cjs|js)\b/g)??[])
      .filter(p=>/(?:test|spec)/i.test(p.split('/').at(-1))),
    ...records.filter(e=>e.action?.tool==='test').map(e=>e.action.path)
  ].filter(safe))];
  const lastTest=records.findLast(e=>e.action?.tool==='test');
  // Select the latest attempt first, including failed or incomplete attempts.
  // Filtering for passes first would resurrect proof superseded by a newer run.
  const latest=new Map();
  for(const e of records.slice(lastChange+1)) if(e.action?.tool==='test') latest.set(e.action.path,e);
  const confirmed=e=>e?.complete===true && !e.truncated && !e.omitted && !e.infrastructureUnknown
    && !e.result?.truncated && !e.result?.omitted && e.result?.nextRead==null
    && versionKnown(currentState) && e.stateBefore===currentState && e.stateAfter===currentState
    && !e.changes?.length && testOutcome(e.ok,e.result)==='pass';
  const missing=paths.filter(p=>!confirmed(latest.get(p)));
  const failed=missing.some(p=>latest.has(p));
  return {paths,missing,failed,lastChange,lastTest,verified:paths.length>0 && missing.length===0};
}

export function publicCompletionObligation({goal, records=[], budget={}, requestCosts=[]}={}) {
  const {missing,failed,lastChange,lastTest,verified}=publicCompletionEvidence({goal,records});
  const action=verified ? {tool:'finish'}
    : missing.length && lastChange>=0 ? {tool:'test',path:missing[0]} : null;
  // Reserve the concrete test(s) and finish before another model round becomes
  // unaffordable. Estimate from observed generation costs, not an arbitrary
  // fixed token threshold; this is a scheduling heuristic, never a hard bound.
  const reserveActions=missing.length+1;
  const roundCost=Math.max(0,...requestCosts.filter(Number.isFinite));
  const urgent=Boolean(action) && (budget.remainingActions<=reserveActions+1
    || roundCost>0 && budget.remainingTokens<=roundCost*(reserveActions+1));
  return {action, urgent:urgent&&!failed, reason:failed?'public-test-needs-diagnosis'
    : action?.tool==='finish'?'current-public-suites-passed':action?'public-verification-outstanding':'public-test-path-unknown',
    missingTests:missing,reserveActions,estimatedRoundTokens:roundCost,
    evidenceStep:lastTest?.index??null};
}

// A bounded public recovery action, consumed only when generation has no
// admissible candidate. It cannot invent an edit or use independent acceptance.
export function publicNextObligation({goal,records=[],messages=[]}={}) {
  const proof=publicCompletionEvidence({goal,records});
  if(proof.verified) return {phase:'finish',reason:'current-public-suites-passed',action:{tool:'finish'},evidenceStep:proof.lastTest?.index??null};
  if(proof.failed) {
    const failure=records.findLast(e=>e.action?.tool==='test'&&proof.missing.includes(e.action.path));
    const since=records.slice(records.indexOf(failure)+1);
    const paths=[...new Set([...records.slice(0,records.indexOf(failure)).flatMap(e=>e.changes??[]).map(c=>c.path).reverse(),failure.action.path])];
    const path=paths.find(p=>!since.some(e=>e.ok&&e.action?.tool==='read'&&e.action.path===p));
    return {phase:'diagnose',reason:'public-test-needs-diagnosis',evidenceStep:failure.index,
      action:path?{tool:'read',path,offset:1,column:0,limit:100}:null,
      recoveryReason:`diagnose-test-observation:${failure.index}`};
  }
  if(proof.lastChange>=0&&proof.missing.length) return {phase:'verify',reason:'public-verification-outstanding',
    action:{tool:'test',path:proof.missing[0]},evidenceStep:records[proof.lastChange]?.index??null};
  for(const message of [...messages].reverse()) {
    if(message.role!=='user') continue;
    let o;try {o=JSON.parse(message.content);} catch {continue;}
    const next=o.result?.nextRead;
    if(next?.path&&Number.isSafeInteger(next.offset)&&Number.isSafeInteger(next.column)) {
      return {phase:'explore',reason:'incomplete-visible-read',action:{tool:'read',...next},evidenceStep:o.observation};
    }
  }
  return {phase:'explore',reason:'new-evidence-or-concrete-repair-required',action:null,evidenceStep:null};
}

// The raw requested window has already executed; asking for it again would
// reproduce the same clipped prefix. Continue at the exact visible boundary.
export function publicReadContinuation({records=[],messages=[],candidate}={}) {
  const a=candidate?.action??candidate;
  if(a?.tool!=='read'||candidate?.recoveryReason) return null;
  const current=records.at(-1)?.stateAfter;
  const matches=e=>['path','offset','column','limit'].every(k=>(e.action[k]??(k==='offset'?1:k==='column'?0:k==='limit'?200:undefined))
    ===(a[k]??(k==='offset'?1:k==='column'?0:k==='limit'?200:undefined)));
  if(!records.some(e=>e.ok&&e.action?.tool==='read'&&e.stateBefore===current&&e.stateAfter===current&&matches(e))) return null;
  for(const m of [...messages].reverse()) {
    let o;try {o=JSON.parse(m.content);} catch {continue;}
    const e=records.find(e=>e.index===o.observation),next=o.result?.nextRead;
    if(!e||!e.ok||!next||e.action?.tool!=='read'||e.action.path!==a.path||e.stateBefore!==current||e.stateAfter!==current) continue;
    if(records.some(matches)) {
      return {phase:'explore',reason:'continue-clipped-request-instead-of-repeating-prefix',
        action:{tool:'read',...next},evidenceStep:e.index};
    }
  }
  return null;
}

// Use structured process metadata only, never the tool body or a private verdict.
function testOutcome(ok, result) {
  if (!Number.isSafeInteger(result?.code) || result.code < 0
    || (result.timedOut != null && result.timedOut !== false) || result.signal != null) return 'unknown';
  if (result.code === 0 && ok === true) return 'pass';
  if (result.code > 0 && ok === false) return 'fail';
  return 'unknown';
}

function incompleteRead(action, result) {
  // The raw executor window has no truncation flag. Use its range metadata;
  // context projection may additionally truncate a window and supply nextRead.
  if (action?.tool !== 'read') return false;
  const offset = result?.offset;
  const limit = action.limit ?? 200;
  const total = result?.totalLines;
  return Number.isSafeInteger(offset) && offset > 0 && Number.isSafeInteger(limit) && limit > 0
    && Number.isSafeInteger(total) && limit <= total - offset;
}

// One planner per episode. Call in executor order after the state controller
// has observed the event. The version IDs stay private to this instance.
export function createEvidencePlanner() {
  let plan = guidance('explore', 'no-observation-yet', null, 'gather-evidence');
  let state;
  let observationStep = null, observationStatus = 'none', continuation = null;

  function view() {
    return {
      ...plan,
      ...(continuation && {reason: continuation, nextIntent: 'continue-observation'}),
      observationStep, observationStatus
    };
  }

  function update({event, stateBefore, stateAfter} = {}) {
    const step = validIndex(event?.index) ? event.index : null;
    if (step !== null && observationStep !== null && step <= observationStep) return view();
    if (step !== null) observationStep = step;
    continuation = null;

    const known = versionKnown(stateBefore) && versionKnown(stateAfter);
    const changed = (known && stateBefore !== stateAfter) || (Array.isArray(event?.changes) && event.changes.length > 0);
    const discontinuity = known && state !== undefined && state !== stateBefore;
    state = known ? stateAfter : undefined;
    const action = event?.action, result = event?.result;
    const partial = event?.complete === false || event?.truncated === true || event?.omitted === true
      || result?.truncated === true || result?.omitted === true || result?.nextRead != null || incompleteRead(action, result);
    const isTest = action?.tool === 'test';
    const test = isTest ? testOutcome(event.ok, result) : null;
    const unknown = step === null || !known || event?.infrastructureUnknown === true || result == null
      || typeof event?.ok !== 'boolean' || test === 'unknown';
    observationStatus = partial ? 'partial' : unknown ? 'unknown' : 'complete';

    // A mutation takes precedence even when a test reports success: the run
    // does not verify the snapshot it left behind. A gap also expires old proof.
    if (changed || discontinuity) {
      plan = verify(changed ? 'workspace-changed' : 'state-chain-gap', step);
      return view();
    }
    if (!known || step === null) {
      // The old pass cannot survive loss of version/provenance.
      if (plan.phase === 'finish') plan = verify('verification-state-unknown', null);
      continuation = 'observation-state-or-step-unknown';
      return view();
    }
    if (observationStatus !== 'complete') {
      // Keep a known diagnosis or outstanding verification. An inconclusive
      // newer test supersedes an old pass, so it cannot reappear after a read.
      if (isTest && (plan.phase === 'finish' || plan.phase === 'explore')) {
        plan = verify('test-not-confirmed', step);
      }
      continuation = partial ? 'incomplete-observation' : 'observation-unknown';
      return view();
    }
    if (test === 'fail') plan = guidance('diagnose', 'current-state-test-failed', step, 'diagnose');
    else if (test === 'pass') plan = guidance('finish', 'current-state-test-passed', step, 'finish');
    else if (plan.phase === 'explore') plan = guidance('explore', 'no-test-evidence-yet', step, 'gather-evidence');
    return view();
  }

  return {update, view};
}
