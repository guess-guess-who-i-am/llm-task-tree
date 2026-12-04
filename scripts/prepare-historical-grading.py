"""Attach only frozen, pre-execution source material. Never read trial outputs."""
import json
import pathlib
import ast
import hashlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT/'test-runs/historical-task-grading-20261102'


def prepare():
    corpus = json.loads((OUT/'corpus.json').read_text())
    manifests = {}
    for name in ['local', 'public']:
        for row in json.loads((ROOT/f'test-runs/deepseek-paired-20261102/manifest-{name}.json').read_text()):
            manifests[row['id']] = pathlib.Path(row['baseline'])
    packets, sources = [], []
    for row in corpus['packets']:
        packet = dict(row['blind'])
        group = row['group']
        base = manifests.get('local-tree' if group == 'hospital-requirement-tree' else group)
        materials = []
        selected = {'hospital-requirement-tree': ('source.md', None),
                    'swe-flask': ('src/flask/blueprints.py', ['__init__']),
                    'swe-requests': ('requests/models.py', ['_get_idna_encoded_host','prepare_url'])}
        if base and group in selected:
            file, functions = selected[group]
            text = (base/file).read_text()
            if functions:
                lines = text.splitlines()
                nodes = [n for n in ast.walk(ast.parse(text)) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name in functions]
                # BlueprintSetupState has a second constructor; include both
                # with class-independent line locations, never the fixed implementation.
                content = '\n\n'.join(f'lines {n.lineno}-{n.end_lineno}:\n'+'\n'.join(lines[n.lineno-1:n.end_lineno]) for n in nodes)
            else:
                content = text
            materials.append({'path':file, 'content':content, 'provenance':'frozen-baseline-before-agent-execution'})
            sources.append({'packetId':packet['packetId'],'path':str(base/file),'sha256':hashlib.sha256(text.encode()).hexdigest()})
        packet['preExecutionMaterials'] = materials
        packet['materialStatus'] = 'frozen selected initial materials; not full repository inspection' if materials else 'request-only; missing initial files must remain an uncertainty'
        packets.append(packet)
    (OUT/'analysis-packets.json').write_text(json.dumps(packets,ensure_ascii=False,indent=2)+'\n')
    (OUT/'initial-source-provenance.json').write_text(json.dumps(sources,ensure_ascii=False,indent=2)+'\n')
    return packets


if __name__ == '__main__':
    print(json.dumps({'packets':len(prepare())}))
