#!/usr/bin/env python3
"""Generate a private handoff snapshot; never mutate the source directory.

prepare -> Gitleaks dir (private report) -> finish --findings report.json.
Large originals and external resources become verified Git-sized payload parts.
"""
import argparse
import base64
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import time

LIMIT = 64 * 1024 * 1024
CACHE_DIRS = {'.git', 'node_modules', '__pycache__', '.venv', '.pytest_cache', '.cache', 'dist', 'test-runs'}
SECRET_NAMES = {'api-connections.json', 'auth.json', 'credentials.json', 'web-search-config.json',
                'id_rsa', 'id_ed25519', '.npmrc', '.netrc'}
def sha(file):
    digest = hashlib.sha256()
    with open(file, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''): digest.update(block)
    return digest.hexdigest()
def json_write(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
def redact_bytes(data, secrets):
    for value in sorted(secrets, key=len, reverse=True):
        secret=value.encode();replacement=b'REDACTED_FOR_PORTABLE_DELIVERY'
        data=data.replace(secret,replacement)
        data=data.replace(secret.hex().encode(),replacement)
        data=data.replace(secret.hex().upper().encode(),replacement)
    return data
def redact_encoded(data, secrets):
    values=[value.encode() for value in secrets]
    def replace(match):
        token=match.group()
        try:decoded=base64.b64decode(token+b'='*((-len(token))%4),altchars=b'-_',validate=True)
        except (ValueError,base64.binascii.Error):return token
        original=decoded
        for secret in values:decoded=decoded.replace(secret,b'REDACTED_FOR_PORTABLE_DELIVERY')
        if decoded==original:return token
        encoded=base64.urlsafe_b64encode(decoded) if b'-' in token or b'_' in token else base64.b64encode(decoded)
        return encoded if token.endswith(b'=') else encoded.rstrip(b'=')
    return re.sub(rb'[A-Za-z0-9+/_-]{20,}={0,2}',replace,data)
def blocked(name):
    return (name in SECRET_NAMES or name == '.env' or (name.startswith('.env.') and name != '.env.example')
            or bool(re.search(r'\.(?:pem|p12|pfx)$', name, re.I)))
def copy_tree(source, destination, excluded, label, seen=None):
    seen = set() if seen is None else seen
    source = Path(source)
    if not source.exists():
        raise RuntimeError('Required delivery input missing: ' + str(source))
    canonical = source.resolve()
    if canonical in seen: raise RuntimeError('Circular directory link: ' + str(source))
    seen.add(canonical)
    destination.mkdir(parents=True, exist_ok=True)
    for item in sorted(source.iterdir()):
        relative = label + '/' + item.name
        if item.name in CACHE_DIRS or blocked(item.name) or item.name.endswith(('.pyc', '.DS_Store')):
            excluded.append({'path': relative, 'reason': 'credential' if blocked(item.name) else 'cache-or-reinstallable-dependency'})
            continue
        # These are live process/lease files, never resumable tasks on a new host.
        if item.name.startswith('.task-tree-') and not item.is_dir():
            excluded.append({'path': relative, 'reason': 'host-process-state'})
            continue
        if item.name == 'runtime' and label.endswith('/macos/IDE'):
            excluded.append({'path': relative, 'reason': 'platform-runtime-installed-by-launcher'})
            continue
        target = destination / item.name
        if item.is_symlink(): shutil.copy2(item, target, follow_symlinks=False)
        elif item.is_dir(): copy_tree(item, target, excluded, relative, seen.copy())
        elif item.is_file(): shutil.copy2(item, target, follow_symlinks=True)
        else: raise RuntimeError('Unsupported delivery input: ' + str(item))
def prepare(args):
    out = args.output.resolve()
    if out.exists(): raise RuntimeError('Output already exists; use a new snapshot directory')
    if out == args.source.resolve() or args.source.resolve() in out.parents: raise RuntimeError('Output must be outside source')
    excluded=[]
    copy_tree(args.source, out, excluded, 'ide')
    portable = out / '.portable'
    codex = Path.home() / '.codex'
    for name in ['resource-packages', 'resource-adapters']:
        copy_tree(codex/name, portable/'profile'/name, excluded, 'codex/'+name)
    copy_tree(args.skills, portable/'skills', excluded, 'skills')
    copy_tree(Path.home()/'.agents/skills', portable/'agent-skills', excluded, 'agent-skills')
    profile=portable/'profile'
    registry=profile/'skill-registry'
    registry.mkdir(parents=True,exist_ok=True)
    # Exact source registries and original packages; only generated paths rebound.
    for name in ['resource-modules.json','external-skills-manifest.json','skills-index.json',
                 'routing-rules.json','external-library-config.json','external-library-manifest.json']:
        file=codex/'skill-registry'/name
        if file.exists(): shutil.copy2(file,registry/name)
    if (codex/'AGENTS.md').exists(): shutil.copy2(codex/'AGENTS.md',profile/'AGENTS.md')
    config='[agents]\nenabled = true\nmax_concurrent_threads_per_session = 20\n'
    (profile/'config.toml').write_text(config)
    hooks=profile/'hooks';hooks.mkdir()
    for file in (codex/'hooks').iterdir():
        if file.is_file() and file.suffix in ['.mjs','.py','.json']:
            shutil.copy2(file,hooks/file.name)
    templates={}
    replacements=[(str(codex),'__PORTABLE_CODEX_ROOT__'),(str(args.skills.resolve()),'__PORTABLE_SKILL_ROOT__'),
                  (str(Path.home()/'.agents/skills'),'__PORTABLE_AGENT_ROOT__'),(str(args.source.resolve()),'__PORTABLE_IDE_ROOT__')]
    for file in list(registry.glob('*.json'))+list((profile/'resource-adapters').rglob('MODULE.md')):
        text=file.read_text()
        for original,token in replacements:text=text.replace(original,token)
        templates[str(file.relative_to(profile)).replace(os.sep,'/')]=text
        file.write_text(text)
    json_write(profile/'path-templates.json',templates)
    source_commit=subprocess.check_output(['git','-C',str(args.source),'rev-parse','HEAD'],text=True).strip()
    json_write(out/'DELIVERY-MANIFEST.json',{'schemaVersion':'complete-ide-delivery/1','sourceCommit':source_commit,
        'sourceDirectory':str(args.source),'createdAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),
        'excluded':excluded,'sanitizedFiles':[],'files':[]})
    # Ignore only re-created local files in the generated private snapshot.
    (out/'.gitignore').write_text('node_modules/\n.portable/runtime/\n.portable/tools/\n.portable/dependencies.json\n.portable/restored.json\n.env\napi-connections.json\napi-tree-connections/\n*.log\n.task-tree-*\n')
    print(json.dumps({'phase':'prepared','output':str(out),'excludedEntries':len(excluded)}),flush=True)
def finish(args):
    out=args.output.resolve(); manifest_file=out/'DELIVERY-MANIFEST.json'
    manifest=json.loads(manifest_file.read_text())
    # Gitleaks' raw secrets are consumed only inside this process, never logged.
    findings=json.loads(args.findings.read_text())
    grouped=collections.defaultdict(set)
    for row in findings:
        file=Path(row['File'])
        if not file.is_absolute():file=out/file
        file=file.resolve()
        if out not in file.parents:raise RuntimeError('Finding outside snapshot')
        if row.get('Secret'):grouped[file].add(row['Secret'])
    for file,secrets in grouped.items():
        if not file.is_file():continue
        data=file.read_bytes();before=data
        data=redact_bytes(data,secrets)
        if any('decoded:base64' in row.get('Tags',[]) and Path(row['File']).resolve()==file for row in findings):
            data=redact_encoded(data,secrets)
        if data!=before:
            file.write_bytes(data)
            manifest['sanitizedFiles'].append(str(file.relative_to(out)))
    # Generated templates may contain the same secret represented as JSON escapes.
    template=out/'.portable/profile/path-templates.json'
    data=json.loads(template.read_text())
    for key,value in data.items():
        for secrets in grouped.values():
            for secret in secrets:value=value.replace(secret,'REDACTED_FOR_PORTABLE_DELIVERY')
        data[key]=value
    json_write(template,data)
    # Every file has a final-byte checksum before compression. No hashing secrets.
    payload_roots=[out/'.portable/profile',out/'.portable/skills',out/'.portable/agent-skills']
    large=[]
    for directory,dirs,files in os.walk(out):
        dirs[:]=[name for name in dirs if name not in ['.git','payload']]
        for name in files:
            file=Path(directory)/name
            if file==manifest_file:continue
            if file.is_symlink():
                manifest['files'].append({'path':str(file.relative_to(out)).replace(os.sep,'/'),'bytes':0,
                    'symlink':os.readlink(file),'storage':'git'})
                continue
            relative=str(file.relative_to(out)).replace(os.sep,'/')
            in_payload=any(base==file or base in file.parents for base in payload_roots)
            if file.stat().st_size>LIMIT and not in_payload:large.append(file);in_payload=True
            manifest['files'].append({'path':relative,'bytes':file.stat().st_size,'sha256':sha(file),'storage':'payload' if in_payload else 'git'})
    archive=out.parent/(out.name+'.payload.tar.gz')
    with tarfile.open(archive,'w:gz',compresslevel=6,format=tarfile.PAX_FORMAT) as tar:
        for file in payload_roots+large:tar.add(file,arcname=str(file.relative_to(out)),recursive=True)
    parts=[];part_dir=out/'.portable/payload';part_dir.mkdir(parents=True)
    with archive.open('rb') as source:
        while True:
            block=source.read(LIMIT)
            if not block:break
            name='part-'+str(len(parts)).zfill(4);(part_dir/name).write_bytes(block)
            parts.append({'name':name,'bytes':len(block),'sha256':hashlib.sha256(block).hexdigest()})
    payload={'parts':parts,'sha256':sha(archive),'archiveBytes':archive.stat().st_size}
    json_write(out/'.portable/payload.json',payload)
    for file in payload_roots+large:
        if file.is_dir():shutil.rmtree(file)
        else:file.unlink()
    archive.unlink()
    manifest['payload']=payload
    manifest['fileCount']=len(manifest['files'])
    manifest['bytes']=sum(file['bytes'] for file in manifest['files'])
    json_write(manifest_file,manifest)
    print(json.dumps({'phase':'finished','files':manifest['fileCount'],'bytes':manifest['bytes'],
        'sanitizedFiles':len(manifest['sanitizedFiles']),'payloadParts':len(parts),'payloadBytes':payload['archiveBytes']}),flush=True)
if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('phase',choices=['prepare','finish'])
    parser.add_argument('--source',type=Path,default=Path(__file__).resolve().parent.parent)
    parser.add_argument('--skills',type=Path,default=Path('/Library/hyf/并行ide/skills'))
    parser.add_argument('--output',type=Path,required=True);parser.add_argument('--findings',type=Path)
    args=parser.parse_args()
    (prepare if args.phase=='prepare' else finish)(args)
