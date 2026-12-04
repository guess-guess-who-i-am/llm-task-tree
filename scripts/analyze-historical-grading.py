"""Join blinded preflight profiles to old outcomes, keeping configurations separate."""
import collections
import importlib.util
import json
import pathlib
import statistics

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT/'test-runs/historical-task-grading-20261102'


def value(row):
    a = row.get('analysis')
    return json.loads(a) if isinstance(a,str) else a


def error_category(text):
    text = str(text or '')
    # Symptoms, not an assertion of which provider caused them.
    if any(x in text for x in ['上下文容量','上下文超','摘要未']): return 'context-or-compaction'
    if any(x in text for x in ['超时','HTTP','UND_ERR','流提前结束','terminated']): return 'transport-or-api-symptom'
    if any(x in text for x in ['格式无效','JSON']): return 'review-format'
    if any(x in text for x in ['输入仍缺失','TASK_INPUT_UNAVAILABLE','输入在原项目','依赖任务失败']): return 'handoff-or-dependency'
    if 'git diff' in text: return 'git-integration'
    if '输出达到长度' in text: return 'output-capacity'
    return 'unclassified-needs-case-study'


def grading(corpus, replay):
    results=[]
    for p in corpus['packets']:
        rs=[r for r in replay['rows'] if r['packetId']==p['blind']['packetId']]
        good=[value(r)for r in rs if r['status']=='completed' and value(r)]
        levels=[a['level']for a in good]
        results.append({'group':p['group'],'packetId':p['blind']['packetId'],
          'level':levels[0] if len(levels)==2 and len(set(levels))==1 else None,
          'levels':levels,'agreed':len(levels)==2 and len(set(levels))==1,
          'parallelUnits':[len(a['parallelUnits'])for a in good],
          'coupling':[a['coupling']for a in good],
          'deliverables':[a['deliverables']for a in good],
          'inputUncertainties':[a['uncertainties']for a in good]})
    rounds=[t for r in replay['rows']for t in r.get('timing',{}).get('rounds',[])]
    return {'groups':results,'summary':{'groups':len(results),'replays':len(replay['rows']),
       'levelAgreements':sum(r['agreed']for r in results),
       'couplingAgreements':sum(len(r['coupling'])==2 and len(set(r['coupling']))==1 for r in results),
       'deliverableAgreements':sum(len(r['deliverables'])==2 and len(set(r['deliverables']))==1 for r in results),
       'medianSeconds':statistics.median(r['wallMs']/1000 for r in replay['rows']),
       'tokensReported':sum(r.get('tokenUsage',{}).get('totalTokens',0)for r in rounds),
       'tokenReportingComplete':bool(rounds) and all(r.get('tokenUsage')for r in rounds)}}


def dominate(a,b):
    # Quality is an objective too; no arbitrary scalar utility or weights.
    return a['qualityRate']>=b['qualityRate'] and a['seconds']<=b['seconds'] and a['tokens']<=b['tokens'] and (a['qualityRate']>b['qualityRate'] or a['seconds']<b['seconds'] or a['tokens']<b['tokens'])


def old_fixed_experiment(grades):
    d=json.loads((ROOT/'docs/capability-granularity-20261013.json').read_text())
    cases=d['cases'];mapping={'small':'eight-string-modules','medium':'eight-algorithm-modules','complex':'eight-advanced-modules'}
    stats=[]
    for family in ['small','medium','complex']:
        for width in [1,2,4,8]:
            rs=[c for c in cases if c['family']==family and c['width']==width]
            qualified=[c for c in rs if c.get('eligible') and c.get('modelMatched') and c.get('actualWorkers')==width]
            stats.append({'family':family,'grade':grades[mapping[family]],'workers':width,'n':len(rs),
              'qualified':len(qualified),'qualityRate':len(qualified)/len(rs),
              'seconds':statistics.mean(c['wallMs']/1000 for c in rs),
              'tokens':statistics.mean(c['tokens']['totalTokens']for c in rs),
              'fullUsage':all(c['tokens'].get('complete')for c in rs),
              'mixedModels':sum(c.get('modelMatched')is False for c in rs),
              'limitation':'Two co-loaded repeats; original gate; cost of failed attempts without provider usage unknown.'})
    frontiers=[]
    for family in mapping:
        rs=[r for r in stats if r['family']==family]
        frontiers.append({'family':family,'workers':[r['workers']for r in rs if not any(dominate(o,r)for o in rs)]})
    # Real held-out family, not random row split. A grade without a peer abstains.
    tests=[]
    for family in mapping:
        grade=grades[mapping[family]];peers=[f for f in mapping if f!=family and grades[mapping[f]]==grade]
        if not peers:
            tests.append({'heldOutFamily':family,'grade':grade,'status':'abstain-no-independent-same-grade-task'})
            continue
        for repeat in [0,1]:
            train=[c for c in cases if c['family']in peers and c['repeat']==1-repeat]
            candidates=[]
            for width in [1,2,4,8]:
                rs=[c for c in train if c['width']==width]
                if all(c.get('eligible') and c.get('modelMatched') and c.get('actualWorkers')==width for c in rs):
                    candidates.append((statistics.mean(c['wallMs']for c in rs),width))
            if not candidates:
                tests.append({'heldOutFamily':family,'repeat':repeat,'status':'abstain-no-qualified-peer'})
                continue
            selected=min(candidates)[1]
            actual=next(c for c in cases if c['family']==family and c['repeat']==repeat and c['width']==selected)
            valid=[c for c in cases if c['family']==family and c['repeat']==repeat and c.get('eligible') and c.get('modelMatched') and c.get('actualWorkers')==c['width']]
            fastest=min(valid,key=lambda c:c['wallMs'])
            tests.append({'heldOutFamily':family,'repeat':repeat,'grade':grade,'peerFamilies':peers,
                          'selectedWorkers':selected,'qualified':bool(actual.get('eligible') and actual.get('modelMatched')),
                          'seconds':actual['wallMs']/1000,'hindsightFastestWorkers':fastest['width'],
                          'secondsOverHindsight':(actual['wallMs']-fastest['wallMs'])/1000,
                          'limitation':'Earliest simple grade-only transfer baseline; fastest evaluated after selection only for scoring; not tuned on holdout.'})
    return {'source':'docs/capability-granularity-20261013.json','strata':stats,'exploratoryPareto':frontiers,'leaveFamilyOut':tests}


def analyze():
    corpus=json.loads((OUT/'corpus.json').read_text());replay=json.loads((OUT/'preflight-replays.json').read_text())
    g=grading(corpus,replay);grades={r['group']:r['level']for r in g['groups']}
    failures=[r for r in corpus['rows']if r['outcome']['status']=='failed']
    byconfig=collections.defaultdict(list)
    for r in corpus['rows']:
        key=json.dumps([r['taskGroup'],r['configuration'],r['outcome'].get('actualWorkers')],sort_keys=True)
        byconfig[key].append(r)
    strata=[]
    for rows in byconfig.values():
        r=rows[0];success=[x for x in rows if x['outcome']['status']=='completed' and x['outcome']['qualityPassed']is True]
        strata.append({'group':r['taskGroup'],'grade':grades[r['taskGroup']],'configuration':r['configuration'],
          'workers':r['outcome'].get('actualWorkers'),'n':len(rows),'recordedGateSuccesses':len(success),
          'medianSeconds':statistics.median(x['outcome']['wallMs']/1000 for x in rows if x['outcome']['wallMs']is not None) if any(x['outcome']['wallMs']is not None for x in rows)else None,
          'completeReportedCosts':sum(bool((x['outcome'].get('tokens')or{}).get('complete'))for x in rows),
          'runIds':[x['runId']for x in rows]})
    real=json.loads((OUT/'real-corpus.json').read_text());rr=json.loads((OUT/'real-preflight-replays.json').read_text())
    result={'schema':'historical-grading-analysis/v1','benchmarkGrading':g,'realGrading':grading(real,rr),
      'benchmarkStats':corpus['stats'],'realStats':real['stats'],
      'failedBenchmarkSymptoms':dict(collections.Counter(error_category(r['outcome']['error'])for r in failures)),
      'configurationSeparatedStrata':strata,'oldControlledExperiment':old_fixed_experiment(grades),
      'limits':['Semantic levels are predeclared demand descriptors, not calibrated probability of success.',
                'Missing initial source is not evidence of inherent task complexity.',
                'Real parent tasks, descendants, recoveries and repeated requests are not independent samples.',
                'Unknown runtime hashes/configurations are not matching configurations merely because both are null.',
                'Descriptive same-grade statistics do not identify a causal optimal headcount.']}
    (OUT/'analysis.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
    return result


if __name__ == '__main__':
    r=analyze();print(json.dumps({k:r[k]for k in ['benchmarkStats','realStats','failedBenchmarkSymptoms']},ensure_ascii=False,indent=2));print(json.dumps(r['oldControlledExperiment']['leaveFamilyOut'],ensure_ascii=False,indent=2))
