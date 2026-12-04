"""Read-only structural audit. No prompt bodies, shell commands or credentials in output.

Diagnostics are preferred; persisted timing fills missing model rounds. Model time
is aggregate work, NOT wall time. Summary requests and compactions stay separate.
"""
import argparse, collections, datetime, gzip, json, math, pathlib, re, time


def stamp(value):
    try:
        return datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000
    except (ValueError, TypeError, AttributeError):
        return None


def union(intervals):
    points = sorted((a, b) for a, b in intervals if a is not None and b is not None and b >= a)
    total = 0
    end = None
    for a, b in points:
        total += max(0, b - max(a, end if end is not None else a))
        end = max(b, end if end is not None else b)
    return total


def overlap(intervals):
    events = sorted([(a, 1) for a, b in intervals if b > a] + [(b, -1) for a, b in intervals if b > a])
    active = peak = 0
    for _, change in events:
        active += change
        peak = max(peak, active)
    return peak


def distribution(values):
    values = sorted(x for x in values if isinstance(x, (int, float)) and math.isfinite(x))
    def q(p):
        return values[min(len(values)-1, math.ceil(p * len(values))-1)] if values else None
    return {'n': len(values), 'sum': sum(values), 'p50': q(.5), 'p90': q(.9), 'p99': q(.99), 'max': max(values, default=None)}


def audit(root):
    root = pathlib.Path(root)
    rounds = {}
    counters = collections.Counter()
    event_types = collections.Counter()
    error_codes = collections.Counter()
    examples = collections.defaultdict(list)
    tools = collections.Counter()
    tool_ms = collections.Counter()
    tool_failures = collections.Counter()
    hook_ms, capacity_ms, summaries, compactions, runs = [], [], {}, {}, []
    diagnostics_turns, timing_turns, retries, read_waves = set(), set(), [], []
    failures = []
    oldest, newest = None, None

    def example(kind, value):
        if len(examples[kind]) < 12:
            examples[kind].append(value)

    def add_round(r, source, owner, fallback=False):
        nonlocal oldest, newest
        start = r.get('startedAt')
        if not start or not isinstance(r.get('totalMs'), (int, float)):
            counters['roundsMissingIdentity'] += 1
            return
        # A round number can restart on resume. Timestamp is part of its identity.
        key = (start, r.get('round'))
        if key in rounds:
            counters['duplicateModelRounds'] += 1
            return
        t = stamp(start)
        if t is None:
            counters['invalidRoundTimestamp'] += 1
            return
        oldest = min(oldest or t, t)
        newest = max(newest or t, t)
        row = {k: r[k] for k in ['round','startedAt','totalMs','requestMs','firstDeltaMs','streamMs','requestBytes','toolCalls','finishReason','model','reasoningEffort','outputChars','reasoningChars','toolArgumentChars','components','tokenUsage','contextInput','errorCode'] if k in r}
        row.update(owner)
        row['source'] = source
        row['fallbackTiming'] = fallback
        row['attempts'] = [{k:a[k] for k in ['attempt','status','requestMs','totalMs','errorCode','model'] if k in a} for a in r.get('attempts',[])]
        rounds[key] = row

    def read_json(file):
        try:
            value = json.loads(file.read_text())
            counters['jsonFilesRead'] += 1
            counters['jsonBytesRead'] += file.stat().st_size
            return value
        except Exception as e:
            failures.append({'file':str(file),'error':type(e).__name__+': '+str(e)[:180]})
            return {}

    diagnostic_files = sorted((root/'.task-tree-diagnostics').glob('*.jsonl'))
    for file in diagnostic_files:
        counters['diagnosticFilesRead'] += 1
        counters['diagnosticBytesRead'] += file.stat().st_size
        try:
            with file.open() as stream:
                for number, line in enumerate(stream, 1):
                    try:
                        d = json.loads(line)
                    except Exception as e:
                        failures.append({'file':str(file),'line':number,'error':type(e).__name__})
                        continue
                    counters['diagnosticEvents'] += 1
                    event = d.get('event','')
                    event_types[event] += 1
                    owner = {k:d[k] for k in ['id','role','runId','taskId','threadId','nodeId'] if k in d}
                    ref = {'file':str(file),'line':number,**owner,'at':d.get('at')}
                    if event == 'model/round-completed':
                        diagnostics_turns.add(d.get('id'))
                        add_round(d, ref, owner)
                    if event == 'model/request-retrying':
                        retries.append({**ref,**{k:d[k] for k in ['round','attempt','delayMs','errorCode','reason'] if k in d}})
                    if event == 'execution/capacity-acquired':
                        capacity_ms.append(d.get('waitMs',0))
                    if event == 'tool/completed':
                        name = d.get('toolName','unknown')
                        tools[name] += 1
                        tool_ms[name] += (d.get('timing') or {}).get('durationMs',0)
                        if d.get('failed'):
                            tool_failures[name] += 1
                            example('toolFailure', {**ref,'tool':name,'code':d.get('errorCode'),'exitCode':d.get('exitCode')})
                        if d.get('merge',{}).get('repeated'):
                            counters['repeatedMergeReads'] += 1
                            example('repeatedMerge',ref)
                    if event == 'hook/completed':
                        hook_ms.append(d.get('durationMs',0))
                    if event == 'hook/failed':
                        example('hookFailure',{**ref,'code':d.get('errorCode'),'hookEvent':d.get('hookEvent')})
                    if event == 'execution/repeated-observation':
                        example('repeatedObservation',{**ref,'round':d.get('round'),'previousRound':d.get('previousRound'),'tool':d.get('toolName')})
                    if event == 'execution/process-feedback':
                        counters['processFeedback_'+str(d.get('enforcement','legacy'))] += 1
                    if event == 'context/summary-completed':
                        summaries[(d.get('id'),d.get('startedAt') or d.get('at'))] = {**ref,'durationMs':d.get('durationMs'), 'inputBytes':d.get('inputBytes')}
                    if event.startswith('context/compaction-'):
                        # Only completed compaction events, not start/progress/summary requests.
                        counters[event] += 1
                        if event in ['context/compaction-completed','context/compaction-finished']:
                            compactions[(d.get('id'),d.get('startedAt') or d.get('at'))] = ref
                    if event == 'tools/read-wave-completed':
                        read_waves.append({**ref,**{k:d[k] for k in ['width','concurrency','itemCount','durationMs','kind','mode','failed'] if k in d}})
                    if d.get('errorCode'):
                        error_codes[d['errorCode']] += 1
        except Exception as e:
            failures.append({'file':str(file),'error':type(e).__name__+': '+str(e)[:180]})

    def timing(t, owner, source):
        if not isinstance(t,dict): return
        if t.get('rounds'):
            timing_turns.add(owner.get('id') or owner.get('runId'))
        for r in t.get('rounds',[]):
            add_round(r,source,owner,True)
        # Fallback summary and compaction counts stay separate from diagnostics.
        counters['persistedSummaryRequests'] += len(t.get('summaryRequests',[]))
        counters['persistedCompactionEntries'] += len(t.get('compactions',[]))

    run_files = sorted((root/'.task-tree-runs').glob('*.json'))
    for file in run_files:
        if not re.fullmatch(r'[0-9a-fA-F-]{36}',file.stem):
            counters['nonRunJsonFilesSkipped'] += 1
            continue
        d = read_json(file)
        if not isinstance(d,dict) or not isinstance(d.get('jobs'),list):
            counters['nonRunSchemaFiles'] += 1
            continue
        counters['parallelRuns'] += 1
        job_rows = []
        for j in d['jobs']:
            job_rows.append({k:j[k] for k in ['taskId','parentTaskId','dependsOn','status','startedAt','attemptStartedAt','finishedAt','workerCompleted','substantiveToolCount','contextCompactions','workEstimate'] if k in j})
            counters['jobs'] += 1
            if j.get('error'):
                # Save bounded error text; never the instruction or output body.
                example('jobError',{'runId':d.get('id'),'taskId':j.get('taskId'),'status':j.get('status'),'error':str(j['error'])[:700],'file':str(file)})
            counters['jobCompactionsReported'] += j.get('contextCompactions',0) or 0
        types = collections.Counter()
        for i,e in enumerate(d.get('events',[])):
            kind = e.get('type','')
            types[kind] += 1
            if isinstance(e.get('timing'),dict):
                timing(e['timing'],{'runId':d.get('id'),'taskId':e.get('taskId'),'role':kind}, {'file':str(file),'eventIndex':i})
        created, first = stamp(d.get('createdAt')), min([stamp(j.get('startedAt')) for j in d['jobs'] if stamp(j.get('startedAt')) is not None],default=None)
        runs.append({'id':d.get('id'),'kind':'parallel','file':str(file),'status':d.get('status'),'createdAt':d.get('createdAt'),'updatedAt':d.get('updatedAt'),'finishedAt':d.get('finishedAt'),'jobs':job_rows,'eventTypes':dict(types),'firstWorkerDelayMs':max(0,first-created) if first is not None and created is not None else None})

    direct_file = root/'.task-tree-direct-state.json'
    if direct_file.exists():
        state = read_json(direct_file)
        for d in state.get('runs',[]) if isinstance(state,dict) else []:
            counters['directRuns'] += 1
            timing(d.get('timing'),{'runId':d.get('id'),'id':d.get('turnId'),'role':'direct'}, {'file':str(direct_file),'runId':d.get('id')})
            for x in d.get('integrationTimings',[]) if isinstance(d.get('integrationTimings'),list) else []:
                if isinstance(x,dict): timing(x.get('timing'),{'runId':d.get('id'),'role':'direct-integration'},{'file':str(direct_file),'runId':d.get('id')})
            runs.append({k:d[k] for k in ['id','status','createdAt','updatedAt','workerCompleted','turnId','phase'] if k in d}|{'kind':'direct','file':str(direct_file)})
    rs = sorted(rounds.values(),key=lambda r:r['startedAt'])
    grouped = collections.defaultdict(list)
    for r in rs:
        grouped[(r.get('id') or r.get('runId'),r.get('taskId'),r.get('role'))].append(r)
    streaks = []
    for key, values in grouped.items():
        streak=[]
        for r in values+[{'toolCalls':1}]:
            if r.get('toolCalls') == 0 and r.get('finishReason')=='stop':
                streak.append(r)
            else:
                if len(streak)>=3:
                    streaks.append({'owner':key,'rounds':len(streak),'modelMs':sum(x['totalMs'] for x in streak),'first':streak[0]['source'],'last':streak[-1]['source'],'startedAt':streak[0]['startedAt']})
                streak=[]
    def metrics(subset):
        intervals=[(stamp(r['startedAt']),stamp(r['startedAt'])+r['totalMs']) for r in subset]
        return {'rounds':len(subset),'modelMs':distribution([r['totalMs'] for r in subset]),'requestMs':distribution([r.get('requestMs') for r in subset]),'streamMs':distribution([r.get('streamMs') for r in subset]),'requestBytes':distribution([r.get('requestBytes') for r in subset]),'inputTokens':sum(r.get('tokenUsage',{}).get('inputTokens',0) for r in subset),'cachedInputTokens':sum(r.get('tokenUsage',{}).get('cachedInputTokens',0) for r in subset),'outputTokens':sum(r.get('tokenUsage',{}).get('outputTokens',0) for r in subset),'singleToolRounds':sum(r.get('toolCalls')==1 for r in subset),'zeroToolRounds':sum(r.get('toolCalls')==0 for r in subset),'retryRounds':sum(len(r.get('attempts',[]))>1 for r in subset),'maxModelOverlap':overlap(intervals),'modelIntervalUnionMs':union(intervals),'components':{k:distribution([r.get('components',{}).get(k) for r in subset]) for k in ['toolSchemaBytes','systemMessageBytes','userMessageBytes','toolReceiptBytes']}}
    by_day={day:metrics([r for r in rs if r['startedAt'][:10]==day]) for day in sorted(set(r['startedAt'][:10] for r in rs))}
    for run in runs:
        values=[r for r in rs if r.get('runId')==run.get('id')]
        run['measured']=metrics(values)
    return {'root':str(root),'exists':root.is_dir(),'coverage':dict(counters),'range':{'firstRound':datetime.datetime.fromtimestamp(oldest/1000,datetime.timezone.utc).isoformat() if oldest else None,'lastRound':datetime.datetime.fromtimestamp(newest/1000,datetime.timezone.utc).isoformat() if newest else None},'failures':failures,'metrics':metrics(rs),'byDay':by_day,'eventTypes':dict(event_types),'errorCodes':dict(error_codes),'tools':dict(tools),'toolDurationMs':dict(tool_ms),'toolFailures':dict(tool_failures),'hookMs':distribution(hook_ms),'capacityWaitMs':distribution(capacity_ms),'summaries':list(summaries.values()),'completedCompactions':list(compactions.values()),'retryEvents':retries,'readWaves':read_waves,'zeroToolStopStreaks':streaks,'examples':dict(examples),'runs':runs,'rounds':rs,'diagnosticTurns':len(diagnostics_turns),'timingOwners':len(timing_turns)}


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--roots-json')
    parser.add_argument('--desktop',default='/Users/pku1727/Desktop/ide')
    parser.add_argument('--out')
    args=parser.parse_args()
    roots=json.loads(args.roots_json) if args.roots_json else sorted(str(p) for p in pathlib.Path(args.desktop).iterdir() if p.is_dir() and not p.name.startswith('.'))+['/Library/hyf/并行ide','/Library/hyf/并行ide/llm-task-tree-macos']
    roots=list(dict.fromkeys(str(pathlib.Path(p).resolve()) for p in roots))
    start=time.monotonic()
    data={'observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'rootsRequested':roots,'projects':[audit(p) for p in roots]}
    data['durationMs']=round((time.monotonic()-start)*1000)
    text=json.dumps(data,ensure_ascii=False,separators=(',',':'))
    if args.out:
        pathlib.Path(args.out).parent.mkdir(parents=True,exist_ok=True)
        if args.out.endswith('.gz'):
            with gzip.open(args.out, 'wt', encoding='utf8', compresslevel=6) as stream:
                stream.write(text)
        else:
            pathlib.Path(args.out).write_text(text)
        print(json.dumps({'out':args.out,'bytes':len(text.encode()),'durationMs':data['durationMs'],'projects':len(data['projects']),'runs':sum(len(p['runs']) for p in data['projects']),'rounds':sum(p['metrics']['rounds'] for p in data['projects']),'readFailures':sum(len(p['failures']) for p in data['projects'])}))
    else: print(text)


if __name__=='__main__': main()
