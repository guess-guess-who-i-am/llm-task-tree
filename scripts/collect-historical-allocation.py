"""Reuse historical executions without equating snapshots with new trials.

Exports blinded request packets separately from outcome rows. No credentials,
model calls, historical mutations, or retrospective time-based difficulty labels.
"""
import hashlib
import json
import pathlib
import re
from collections import Counter, defaultdict

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / 'test-runs/historical-task-grading-20261102'


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def neutral_request(prompt):
    # These are experiment staffing instructions, not the user's business task.
    markers = ['本次固定', '本次是单Agent对照', '本次是单人对照', '本次是2 Worker',
               '本次是4 Worker', '本次是8 Worker', '请根据本轮工作量决定直接完成或拆分',
               '由你按实际完整交付收益选择独立完成或分工', '本次固定单执行Agent对照']
    for marker in markers:
        if marker in prompt:
            prompt = prompt.split(marker)[0]
    # Older harness puts a fixed-width paragraph on a fresh line.
    prompt = re.split(r'\n(?:本次(?:是)?\d+\s*(?:Worker|个Worker)|本次(?:是)?单Agent|分支0仅负责)', prompt)[0]
    return prompt.strip()


def task_group(prompt, case_id=''):
    # Group known variants together for leakage prevention, not as input grades.
    if 'lib/part0.mjs' in prompt and 'lib/part7.mjs' in prompt:
        if 'JSON Patch' in prompt:
            return 'eight-advanced-modules'
        if '闭区间' in prompt or '滑动窗口均值' in prompt:
            return 'eight-algorithm-modules'
        if '转小写' in prompt and 'camelCase' in prompt:
            return 'eight-string-modules'
    if 'createCache' in prompt and 'runJobs' in prompt and 'parseCsv' in prompt:
        return 'three-runtime-modules'
    known = {'SMALL':'label-single', 'BATCH':'label-batch', 'DOCUMENT':'four-engineering-chapters',
             'SAME_FILE':'offline-note-design', 'DEPENDENT':'read-transform-sum',
             'local-tree':'hospital-requirement-tree'}
    if case_id in known:
        return known[case_id]
    if case_id.startswith('swe-'):
        return case_id
    if case_id in ['feature-packaging', 'feature-sphinx']:
        return case_id
    if 'tiny/label.txt' in prompt:
        return known['SMALL']
    if 'labels/' in prompt and '旧标签' in prompt:
        return known['BATCH']
    if 'chapters/01.md' in prompt:
        return known['DOCUMENT']
    if '离线笔记' in prompt and 'design.md' in prompt:
        return known['SAME_FILE']
    if 'chain/sorted.json' in prompt:
        return known['DEPENDENT']
    return 'request-' + digest(prompt)[:12]


def outcome(c, r):
    q = c.get('quality', c.get('validation')) or {}
    validated = q.get('ok', q.get('passed')) if isinstance(q, dict) else None
    if not isinstance(validated, bool):
        validated = None
    observed = c.get('actualWorkers')
    if observed is None:
        jobs = c.get('jobs') or (r.get('parallel') or {}).get('jobs')
        observed = len(jobs) if jobs else (1 if c.get('adopted') is False or c.get('arm') == 'codex-single' else None)
    return {'status': c.get('status', r.get('status', c.get('lastStatus', 'unknown'))),
            'qualityPassed': validated, 'qualityScope':'recorded-original-gate-not-new-rescoring',
            'wallMs': c.get('wallMs'), 'tokens': c.get('tokens'),
            'actualWorkers': observed,
            'modelMatched': c.get('modelMatched'), 'error': c.get('error') or r.get('error') or '',
            'eligibleAsOriginallyRecorded': c.get('eligible')}


def predecision_reasons(r):
    # Structured decisions are evidence of what was believed then. They are not
    # fed to the blinded grader: fixed staffing can contaminate their rationale.
    found = []
    for i, e in enumerate(r.get('events') or []):
        if e.get('toolName') == 'task_tree_continue_single' and e.get('type') == 'tool/completed':
            v = e.get('result') or {}
            found.append({'eventIndex':i, 'at':e.get('at'), 'reason':v.get('reason'),
                          'evidence':v.get('evidence'), 'source':'structured-single-decision'})
    return found


def collect(root=ROOT):
    docs = root / 'docs'
    patterns = ['node-granularity*.json','capability-*.json','tree-history-parallel*.json',
                'worker-width*.json','parallel-adoption*.json','parallel-document-live*.json']
    files = sorted({p for pattern in patterns for p in docs.glob(pattern)})
    files += sorted((root / 'test-runs/deepseek-paired-20261102').glob('summary-*.json'))
    manifest = []
    by_id = {}
    missing_prompt = []
    for file in files:
        relative = str(file.relative_to(root))
        try:
            data = json.loads(file.read_text())
        except (OSError, ValueError) as e:
            manifest.append({'file':relative, 'error':str(e)})
            continue
        if not isinstance(data, dict):
            manifest.append({'file':relative, 'skipped':'not-run-object'})
            continue
        cases = data.get('cases', data.get('results'))
        if not isinstance(cases, list):
            manifest.append({'file':relative,'skipped':'analysis-or-probe-no-raw-cases'})
            continue
        design = data.get('design') or {}
        n = 0
        for c in cases:
            if not isinstance(c, dict):
                continue
            r = c.get('run') or {}
            if not isinstance(r, dict):
                continue
            prompt = c.get('prompt') or r.get('prompt') or ''
            run_id = c.get('runId') or r.get('id') or c.get('threadId')
            if not run_id:
                # Reports derived from another report often lack identity.
                # Keep the inventory entry; don't create a fake new trial.
                continue
            if not prompt:
                missing_prompt.append({'file':relative,'runId':run_id,'reason':'request-not-preserved'})
                continue
            prompt = neutral_request(prompt)
            o = outcome(c, r)
            revision = design.get('hashes') or data.get('sourceHashes') or design.get('sourceHashes') or {}
            row = {'runId':run_id,'file':relative,'caseId':c.get('caseId',c.get('id')),
                   'request':prompt,'taskGroup':task_group(prompt,c.get('caseId',c.get('id',''))),
                   'startedAt':c.get('startedAt', r.get('createdAt')),
                   'configuration':{'model':design.get('model') or c.get('model') or (r.get('timing') or {}).get('initialModel'),
                                    'revision':digest(revision) if revision else None,
                                    'contextWindowTokens':design.get('contextWindowTokens',c.get('contextWindow')),
                                    'coLoad':design.get('concurrency'),
                                    'harness':c.get('arm','ide-production'),
                                    'sourceUnchanged':data.get('sourceUnchanged')},
                   'requestedWorkers':1 if c.get('arm') == 'codex-single' else c.get('width',data.get('width')),
                   'outcome':o,'predecisionReasons':predecision_reasons(r),
                   'timingModelRounds':len((r.get('timing') or c.get('timing') or {}).get('rounds') or []),
                   'sourceAliases':[relative]}
            prior = by_id.get(run_id)
            if prior:
                aliases = sorted(set(prior['sourceAliases']+[relative]))
                score = lambda x: (x['outcome']['status'] in ['completed','failed','stopped'],
                                   isinstance(x['outcome']['qualityPassed'],bool),
                                   x['outcome']['tokens'] is not None,
                                   len(x['predecisionReasons']), x['timingModelRounds'])
                if score(row) > score(prior):
                    by_id[run_id] = row
                by_id[run_id]['sourceAliases'] = aliases
            else:
                by_id[run_id] = row
            n += 1
        manifest.append({'file':relative,'rawCases':len(cases),'identifiedRequests':n})

    # Latest audit has corrected quality/cost and an immutable original trial.
    derived_path = root / 'test-runs/allocation-audit-20261102/derived-results.json'
    latest = json.loads(derived_path.read_text())
    for c in latest['rows']:
        file = root / f"test-runs/allocation-audit-20261102/trials/{c['id']}/run-latest.json"
        r = json.loads(file.read_text())
        row = {'runId':r['id'],'file':str(file.relative_to(root)), 'caseId':c['id'],
               'request':neutral_request(r['prompt']), 'taskGroup':task_group(r['prompt'],c['id']),
               'startedAt':r.get('createdAt'),
               'configuration':{'model':latest['design']['model'],'revision':latest['design']['revision'],
                                'contextWindowTokens':270000,'coLoad':latest['design']['concurrency'],
                                'harness':'ide-production','sourceUnchanged':latest['frozenRuntimePreserved']},
               'requestedWorkers':c['requestedWorkers'], 'predecisionReasons':predecision_reasons(r),
               'outcome':{'status':c['status'],'qualityPassed':c['validation']['ok'],
                          'completeDelivery':c['completeDelivery'],'countVerified':c['countVerified'],
                          'actualWorkers':c['observedInitialWorkers'], 'modelMatched':None,
                          'wallMs':c['seconds']*1000,'tokens':c['tokens'],
                          'qualityScope':'uniform-corrected-behavior-and-delivery',
                          'error':r.get('error','')},'sourceAliases':[str(file.relative_to(root))]}
        by_id[r['id']]=row
    rows = list(by_id.values())
    groups = defaultdict(list)
    for row in rows:
        groups[row['taskGroup']].append(row)
    packets = []
    for group, candidates in sorted(groups.items()):
        # Select most informative original request, without consulting outcomes.
        best = max(candidates,key=lambda x:len(x['request']))
        packet = {'packetId':'task-'+digest(group)[:10], 'request':best['request'],
                  'preExecutionMaterials':[], 'materialStatus':'request-only; source inspection may still be needed'}
        packets.append({'group':group,'blind':packet,'representativeRunId':best['runId']})
    stats = {'filesInspected':len(files)+1+len(latest['rows']),'identifiedUniqueExecutions':len(rows),
             'taskGroups':len(groups),'byTaskGroup':dict(Counter(r['taskGroup'] for r in rows)),
             'status':dict(Counter(r['outcome']['status'] for r in rows)),
             'withStructuredInitialReason':sum(bool(r['predecisionReasons']) for r in rows),
             'missingRequestRecords':len(missing_prompt),
             'completeReportedUsage':sum(bool((r['outcome'].get('tokens')or{}).get('complete'))for r in rows),
             'limitations':['Task groups are conservative known-template groupings, not task difficulty labels.',
                            'Different runtimes/models/harnesses remain separate configurations.',
                            'Historical recorded gate success is not automatically complete clinical/tree semantic validity.']}
    return {'schema':'historical-allocation-corpus/v1','stats':stats,'rows':rows,
            'packets':packets,'manifest':manifest,'missingRequestRecords':missing_prompt}


if __name__ == '__main__':
    d=collect()
    OUT.mkdir(parents=True,exist_ok=True)
    (OUT/'corpus.json').write_text(json.dumps(d,ensure_ascii=False,indent=2)+'\n')
    (OUT/'blind-packets.json').write_text(json.dumps([x['blind']for x in d['packets']],ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(d['stats'],ensure_ascii=False,indent=2))
