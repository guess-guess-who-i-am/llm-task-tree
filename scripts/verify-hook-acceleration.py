"""Independent full-graph ABA comparison; no live service mutation."""
import cProfile
import importlib.util
import json
import os
from pathlib import Path
import pstats
import sys
import time

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
payload = json.load(sys.stdin)
spec = importlib.util.spec_from_file_location('accelerated_graph', payload['entry'])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
registry = json.loads((Path.home()/'.codex/skill-registry/skills-index.json').read_text())
worker = module._GraphWorker(Path(registry['externalGraphPath']))
installer = module._accelerate_keyword_scoring
term_installer = module._accelerate_term_matching
from graph_tool_call.retrieval import semantic_scorer
original_matching = semantic_scorer._matching_terms
module._accelerate_term_matching = lambda: None
module._accelerate_keyword_scoring = lambda engine: None
worker.query({'query': '定位 IDE 执行延迟，函数计时。', 'top_k': 8})
engine = worker._graph._get_retrieval_engine()
scorer = engine._get_bm25()
original_score = scorer.score
report = {'scope': 'independent full graph; complete input; clear whole-result cache for each run', 'runs': []}
baseline = None
for label in ('baseline', 'optimized', 'baseline-restored'):
    if label == 'optimized':
        installer(engine)
        term_installer()
    elif label == 'baseline-restored':
        module._restore_keyword_interpretation()
        scorer.score = original_score
        semantic_scorer._matching_terms = original_matching
    worker._results.clear()
    start = time.perf_counter()
    result = worker.query({'query': payload['query'], 'top_k': 8})
    if baseline is None:
        baseline = result
    row = {'variant': label, 'wallMs': (time.perf_counter()-start)*1000, 'recordsEqual': result == baseline, 'resultCount': len(result)}
    assert row['recordsEqual'], (label, result, baseline)
    report['runs'].append(row)
    print(json.dumps({'progress': row}), flush=True)
scorer._sparse_index_ready = False
installer(engine)
term_installer()
worker._results.clear()
profiler = cProfile.Profile()
profiler.enable()
worker.query({'query': payload['query'], 'top_k': 8})
profiler.disable()
stats = pstats.Stats(profiler)
report['profile'] = sorted([{'function': name, 'file': file, 'line': line, 'calls': values[1], 'selfMs': values[2]*1000, 'cumulativeMs': values[3]*1000} for (file,line,name),values in stats.stats.items()], key=lambda v: -v['cumulativeMs'])[:70]
report['loads'] = worker.loads
print(json.dumps({'report': report}), flush=True)
