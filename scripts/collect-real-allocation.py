"""Inventory real IDE histories from its own installed-project service records.

No recursive whole-disk scan, no final products fed into initial-analysis packets.
Nested jobs stay grouped under their parent run and cannot inflate independent n.
"""
import collections
import datetime
import hashlib
import json
import pathlib
import plistlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT/'test-runs/historical-task-grading-20261102'


def stamp(value):
    try:
        return datetime.datetime.fromisoformat(value.replace('Z','+00:00')).timestamp()
    except (ValueError, AttributeError, TypeError):
        return None


def measured_overlap(jobs):
    events = []
    for j in jobs:
        a,b = stamp(j.get('startedAt')),stamp(j.get('finishedAt'))
        if a is not None and b is not None and b >= a:
            events.extend([(a,1),(b,-1)])
    current = peak = 0
    for _,delta in sorted(events):
        current += delta
        peak = max(peak,current)
    return {'peakClosedJobIntervals':peak,'closedIntervals':len(events)//2,
            'limitation':'Job lifecycle overlap, not actual model-request concurrency; unfinished intervals omitted.'}


def collect():
    roots = {ROOT, pathlib.Path('/Users/pku1727/Desktop/怎么宣传')}
    for file in (pathlib.Path.home()/'Library/LaunchAgents').glob('local.task-tree.project-*.plist'):
        data = plistlib.loads(file.read_bytes())
        if data.get('WorkingDirectory'):
            roots.add(pathlib.Path(data['WorkingDirectory']))
    rows, manifest, skipped = [], [], []
    seen = set()
    for root in sorted(roots):
        files = list((root/'.task-tree-runs').glob('*.json'))
        manifest.append({'project':str(root),'files':len(files)})
        for file in files:
            d = json.loads(file.read_text())
            request = d.get('objective') or d.get('prompt')
            if not request or not d.get('id'):
                skipped.append({'path':str(file),'reason':'no-execution-request'})
                continue
            if d['id'] in seen:
                continue
            seen.add(d['id'])
            jobs = d.get('jobs') or []
            start,end=stamp(d.get('createdAt')),stamp(d.get('finishedAt') or d.get('completedAt') or d.get('acceptedAt'))
            group = hashlib.sha256((str(root)+'\0'+request).encode()).hexdigest()[:12]
            initial_goal={k:(d.get('goal')or{}).get(k) for k in ['root','stageNodeId','stage','immediate','success']}
            identity=json.dumps([str(root),d.get('sourceSelection'),initial_goal,request],ensure_ascii=False,sort_keys=True)
            rows.append({'runId':d['id'],'project':str(root),'path':str(file),
              'request':request,'taskGroup':'real-'+group,'parentExecution':d.get('parentExecution'),
              'taskInstanceGroup':hashlib.sha256(identity.encode()).hexdigest()[:12],
              'sourceSelection':d.get('sourceSelection'),'initialGoal':initial_goal,
              'createdAt':d.get('createdAt'),'status':d.get('status'),
              'outcome':{'qualityPassed':True if d.get('status')=='accepted' else None,
                         'qualityScope':'production-acceptance-not-independent-new-semantic-rescoring',
                         'wallMs':(end-start)*1000 if start is not None and end is not None else None,
                         'tokens':None,'error':d.get('error')},
              'jobsTotal':len(jobs),'topLevelJobs':sum(not j.get('parentTaskId') for j in jobs),
              'overlap':measured_overlap(jobs),
              'jobs':[{'id':j.get('id'),'parentTaskId':j.get('parentTaskId'),
                       'dependsOn':j.get('dependsOn'),'instruction':j.get('instruction'),
                       'status':j.get('status'),'startedAt':j.get('startedAt'),'finishedAt':j.get('finishedAt'),
                       'error':j.get('error')} for j in jobs]})
    groups = collections.defaultdict(list)
    for row in rows:
        # Follow-up/review/recovery is not an independent initial project task.
        if not row['parentExecution']:
            groups[row['taskGroup']].append(row)
    packets = [{'group':g,'blind':{'packetId':'task-'+g,'request':rs[0]['request'],
                'preExecutionMaterials':[], 'materialStatus':'historical original request only; original files/tree not frozen here; do not infer their contents'},
                'representativeRunId':rs[0]['runId']} for g,rs in sorted(groups.items())]
    d={'schema':'real-historical-allocation/v1','rows':rows,'packets':packets,'manifest':manifest,'skipped':skipped,
       'stats':{'identifiedExecutions':len(rows),'topLevelExecutions':sum(not r['parentExecution']for r in rows),
                'topLevelRequestGroups':len(groups),
                'topLevelContextualTaskGroups':len({r['taskInstanceGroup']for r in rows if not r['parentExecution']}),
                'status':dict(collections.Counter(r['status']for r in rows)),
                'nestedJobs':sum(r['jobsTotal']for r in rows),
                'limitation':'Actual users and nested followups; observational data with mutable runtimes and no isolated worker-count counterfactuals. No complete cost claim.'}}
    OUT.mkdir(parents=True,exist_ok=True)
    (OUT/'real-corpus.json').write_text(json.dumps(d,ensure_ascii=False,indent=2)+'\n')
    return d


if __name__ == '__main__':
    print(json.dumps(collect()['stats'],ensure_ascii=False,indent=2))
