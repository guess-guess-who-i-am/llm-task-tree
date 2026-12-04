"""Profile the installed graph in a separate process; never restart live workers."""
import cProfile
import hashlib
import importlib.util
import json
import os
import pstats
import re
import signal
import sys
import time
from pathlib import Path

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
root = Path.home() / '.codex'
payload = json.load(sys.stdin)
spec = importlib.util.spec_from_file_location('diagnostic_graph', root / 'hooks/graph_skill_index.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
registry = json.loads((root / 'skill-registry/skills-index.json').read_text())
worker = module._GraphWorker(Path(registry['externalGraphPath']))

class DiagnosticDeadline(Exception):
    pass

def expired(signum, frame):
    raise DiagnosticDeadline('isolated diagnostic budget reached; not an IDE task timeout')

signal.signal(signal.SIGALRM, expired)
report = {'schema': 'hook-graph-functions/v1', 'pid': os.getpid(),
          'scope': 'isolated installed graph, no live service changes', 'runs': []}
for item in payload['queries']:
    profiler = cProfile.Profile()
    query = item['query']
    start = time.perf_counter()
    signal.setitimer(signal.ITIMER_REAL, payload.get('budgetSeconds', 35))
    error = None
    results = []
    try:
        profiler.enable()
        results = worker.query({'query': query, 'top_k': 8})
    except DiagnosticDeadline as cause:
        error = str(cause)
    finally:
        profiler.disable()
        signal.setitimer(signal.ITIMER_REAL, 0)
    stats = pstats.Stats(profiler)
    rows = []
    for (file, line, function), (_, calls, own, cumulative, callers) in stats.stats.items():
        rows.append({'file': file, 'line': line, 'function': function, 'calls': calls,
                     'selfMs': own * 1000, 'cumulativeMs': cumulative * 1000})
    rows.sort(key=lambda row: row['cumulativeMs'], reverse=True)
    engine = worker._graph._get_retrieval_engine() if worker._graph else None
    row = {'label': item['label'], 'queryBytes': len(query.encode()),
           'querySha256': hashlib.sha256(query.encode()).hexdigest(),
           'wallMs': (time.perf_counter() - start) * 1000, 'error': error,
           'loads': worker.loads, 'cacheHits': worker.cache_hits, 'resultCount': len(results),
           'prefilter': bool(engine and engine._prefilter_enabled),
           'functions': rows[:90]}
    report['runs'].append(row)
    print(json.dumps({'progress': {k: row[k] for k in ('label', 'wallMs', 'error', 'resultCount')}}, ensure_ascii=False), flush=True)
if payload.get('memoizationExperiment'):
    from graph_tool_call.retrieval.engine import RetrievalEngine
    report['memoizationExperiment'] = []
    for item in payload['memoizationExperiment']:
        query = item['query']
        variants = []
        baseline = None
        for variant, cached in enumerate((False, True, False)):
            worker._results.clear()
            texts = {query, query.lower()}
            for clause in RetrievalEngine._split_query_clauses(query):
                texts.update((clause, clause.lower()))
            original = re.search
            memo = {}
            hits = [0]
            def memoized_search(pattern, string, flags=0):
                if string not in texts:
                    return original(pattern, string, flags)
                key = (pattern, string, flags)
                if key not in memo:
                    memo[key] = original(pattern, string, flags)
                else:
                    hits[0] += 1
                return memo[key]
            if cached:
                re.search = memoized_search
            start = time.perf_counter()
            signal.setitimer(signal.ITIMER_REAL, 100)
            error = None
            results = []
            try:
                results = worker.query({'query': query, 'top_k': 8})
            except DiagnosticDeadline as cause:
                error = str(cause)
            finally:
                re.search = original
                signal.setitimer(signal.ITIMER_REAL, 0)
            elapsed = (time.perf_counter() - start) * 1000
            equal = baseline == results if variant > 0 and baseline is not None and error is None else None
            if variant == 0:
                baseline = results if error is None else None
            row = {'label': item['label'], 'variant': ('baseline', 'query-regex-memoized', 'baseline-restored')[variant], 'memoizeQueryRegexOnly': cached,
                   'wallMs': elapsed, 'error': error, 'resultCount': len(results),
                   'regexCacheHits': hits[0], 'regexCacheEntries': len(memo),
                   'fullResultRecordsEqual': equal}
            variants.append(row)
            print(json.dumps({'progress': row}, ensure_ascii=False), flush=True)
        report['memoizationExperiment'].append(variants)
print(json.dumps({'report': report}, ensure_ascii=False), flush=True)
