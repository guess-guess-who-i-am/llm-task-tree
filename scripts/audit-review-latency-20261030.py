"""Read structural logs once; never add nested/parallel durations to wall time."""
import collections
import datetime
import json
import pathlib
import sys


def millis(at):
    return datetime.datetime.fromisoformat(at.replace('Z', '+00:00')).timestamp() * 1000


def union(intervals):
    end = None
    total = 0
    for left, right in sorted(intervals):
        if end is None or left > end:
            total += right - left
        elif right > end:
            total += right - end
        end = max(end if end is not None else right, right)
    return round(total, 3)


def metrics(events):
    counts = collections.Counter(e['event'] for e in events)
    spans = collections.defaultdict(list)
    tools = collections.Counter()
    opened = {}
    first_delivery = next((millis(e['at']) for e in events if e['event'] == 'execution/delivery'), None)
    model_after_delivery = 0
    no_tool_after_delivery = 0
    derived_summary_starts = 0
    tool_started = {}
    for e in events:
        kind = e['event']
        end = millis(e['at'])
        if kind == 'model/round-completed':
            start = millis(e['startedAt']) if e.get('startedAt') else end - e['totalMs']
            spans['model'].append((start, end))
            if first_delivery is not None and start >= first_delivery:
                model_after_delivery += e['totalMs']
                if not e.get('toolCalls'):
                    no_tool_after_delivery += e['totalMs']
        if kind == 'context/summary-completed':
            start = millis(e['startedAt']) if e.get('startedAt') else end - e['totalMs']
            derived_summary_starts += not bool(e.get('startedAt'))
            spans['summary'].append((start, end))
        if kind == 'context/compaction-started':
            opened['compaction'] = end
        if kind == 'context/compaction-completed':
            start = opened.pop('compaction', end - e.get('durationMs', 0))
            spans['compaction'].append((start, end))
        if kind == 'tool/started':
            tools[e.get('toolName', '')] += 1
            tool_started[e.get('toolCallId')] = end
        if kind == 'tool/completed':
            start = tool_started.pop(e.get('toolCallId'), None)
            if start is not None:
                spans['tool'].append((start, end))
        if kind == 'hook/completed':
            for r in e.get('reports', []):
                if r.get('startedAt') and r.get('endedAt'):
                    spans['hook'].append((millis(r['startedAt']), millis(r['endedAt'])))
    return {
        'startedAt': events[0]['at'] if events else None,
        'endedAt': events[-1]['at'] if events else None,
        'observedSpanMs': round(millis(events[-1]['at']) - millis(events[0]['at']), 3) if events else 0,
        'counts': {k: counts[k] for k in ['model/round-completed', 'context/summary-started',
                  'context/summary-completed', 'context/compaction-started',
                  'context/compaction-completed', 'context/compaction-retrying', 'execution/continuing']},
        'summaryRequestMs': sum(e.get('totalMs', 0) for e in events if e['event'] == 'context/summary-completed'),
        'summaryStatuses': dict(collections.Counter(e.get('status', 'unknown') for e in events if e['event'] == 'context/summary-completed')),
        'summaryStartsDerivedFromDuration': derived_summary_starts,
        'modelRequestMs': sum(e.get('totalMs', 0) for e in events if e['event'] == 'model/round-completed'),
        'intervalUnionMs': {k: union(v) for k, v in spans.items()},
        'modelAfterFirstDeliveryMs': model_after_delivery,
        'noToolModelAfterFirstDeliveryMs': no_tool_after_delivery,
        'deliveryCodes': dict(collections.Counter(code for e in events if e['event'] == 'execution/delivery' for code in e.get('issueCodes', []))),
        'tools': dict(tools),
        '_intervals': spans,
    }


def aggregate(records):
    counter = collections.Counter()
    spans = collections.defaultdict(list)
    for r in records:
        counter.update(r['counts'])
        for k, v in r['_intervals'].items():
            spans[k].extend(v)
    return {'turns': len(records), 'counts': dict(counter),
            'summaryRequestMs': sum(r['summaryRequestMs'] for r in records),
            'modelRequestMs': sum(r['modelRequestMs'] for r in records),
            'intervalUnionMs': {k: union(v) for k, v in spans.items()}}


def audit(root):
    logs = {}
    for file in sorted((root / '.task-tree-diagnostics').glob('*.jsonl')):
        logs[file.stem] = [json.loads(line) for line in file.read_text().splitlines() if line.strip()]
    runs = []
    for file in sorted((root / '.task-tree-runs').glob('*.json')):
        if file.name == 'context-index.json':
            continue
        run = json.loads(file.read_text())
        prefix = 'P_' + run['id'].replace('-', '') + '_'
        groups = collections.defaultdict(dict)
        for tid, events in logs.items():
            if events and str(events[0].get('nodeId', '')).startswith(prefix):
                groups['worker'][tid] = {'source': 'diagnostic', 'events': events}
        forwarded = collections.defaultdict(list)
        host_functions = []
        for event in run.get('events', []):
            notification = event.get('notification', {})
            params = notification.get('params', {})
            tid = params.get('turnId')
            phase = 'review' if event['type'].startswith('final_review') else 'repair' if event['type'].startswith('review_repair') else None
            if phase and tid:
                forwarded[(phase, tid)].append({**params, 'at': event['at'], 'event': notification['method']})
            if event['type'] == 'final_review_timing' and event.get('operation'):
                host_functions.append({k: event[k] for k in ['at', 'operation', 'durationMs', 'status'] if k in event})
        for (phase, tid), events in forwarded.items():
            groups['worker'].pop(tid, None)
            groups[phase][tid] = {'source': 'diagnostic' if tid in logs else 'forwarded-parent-events', 'events': logs.get(tid, events)}
        result = {'runId': run['id'], 'status': run['status'], 'groups': {}, 'hostFunctions': host_functions}
        all_records = []
        for phase, members in groups.items():
            records = []
            for tid, member in members.items():
                data = metrics(member['events'])
                records.append(data)
                all_records.append(data)
            result['groups'][phase] = {'aggregate': aggregate(records), 'turns': [
                {'turnId': tid, 'source': member['source'], **{k: v for k, v in data.items() if k != '_intervals'}}
                for (tid, member), data in zip(members.items(), records)]}
        result['aggregate'] = aggregate(all_records)
        runs.append(result)
    all_events = [e for events in logs.values() for e in events]
    counts = collections.Counter(e['event'] for e in all_events)
    return {'checkedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'scope': str(root), 'diagnosticFiles': len(logs),
            'allObservedDiagnosticCounts': {k: counts[k] for k in ['context/summary-completed', 'context/compaction-started', 'context/compaction-completed', 'context/compaction-retrying']},
            'allObservedSummaryStatuses': dict(collections.Counter(e.get('status', 'unknown') for e in all_events if e['event'] == 'context/summary-completed')),
            'countDefinitions': {'summary': 'one model summary request, possibly one chunk or repair',
                                 'compaction': 'one completed context preparation episode, may contain several summaries',
                                 'union': 'wall-time coverage; nested categories overlap and must not be added'},
            'limitations': ['Logs are a snapshot, not all-time exhaustive history.',
                            'Parent forwarding is used only when the same turn has no diagnostic file.',
                            'Older summary starts without timestamps are derived from end timestamp minus measured totalMs.',
                            'No-tool rounds and time after delivery are not automatically classified as waste.',
                            'Active gaps and incomplete episodes are not counted as completed compression.',
                            'Run groups exclude other runs even if they reused the same thread.'],
            'runs': runs}


if __name__ == '__main__':
    assert union([(0, 10), (5, 15), (20, 22)]) == 17
    assert union([]) == 0
    root, output = map(pathlib.Path, sys.argv[1:3])
    report = audit(root)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'diagnosticFiles': report['diagnosticFiles'], 'counts': report['allObservedDiagnosticCounts'],
                      'runs': [{'id': r['runId'], 'aggregate': r['aggregate'], 'groups': {k: v['aggregate'] for k, v in r['groups'].items()}} for r in report['runs']]}, ensure_ascii=False))
