#!/usr/bin/env python3
"""Import portable prompt commands without modifying any provider installation."""
import argparse
import hashlib
import json
import os
import re
import shutil
import tempfile
import tomllib
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--home', type=Path, default=Path(os.environ.get('T3CODE_REAL_HOME', Path.home())))
parser.add_argument('--base-dir', type=Path)
args = parser.parse_args()
home = args.home.resolve()
base = (args.base_dir or home / '.t3').resolve()
target = base / 'commands'
target.mkdir(parents=True, exist_ok=True)
roots = [
 ('agents', home / '.agents/commands', True),
 ('claude', home / '.claude/commands', True),
 ('codex', home / '.codex/prompts', True),
 ('codex', home / '.codex/commands', True),
 ('gemini', home / '.gemini/commands', True),
 ('gemini', home / '.gemini/config/commands', True),
 ('opencode', home / '.config/opencode/commands', True),
 ('opencode', home / '.config/opencode/command', True),
 ('antigravity', home / '.gemini/antigravity/global_workflows', True),
 ('antigravity', home / '.config/antigravity/workflows', True),
 ('t3', base / 'plugins', False),
 ('codex', home / '.codex/plugins/cache', False),
 ('codex', home / '.codex/.tmp/plugins/plugins', False),
 ('codex', home / '.cache/codex-runtimes/codex-primary-runtime/plugins', False),
 ('codex', Path('/usr/lib/chatgpt/resources/plugins/openai-bundled/plugins'), False),
 ('claude', home / '.claude/plugins/cache', False),
 ('claude', home / '.claude/plugins/marketplaces', False),
 ('claude-app', home / '.claude/plugins/synced', False),
 ('gemini', home / '.gemini/config/plugins', False),
 ('gemini', home / '.gemini/extensions', False),
 ('accounts', base / 'userdata/providers', False),
]
ignore = {'.git','.trash','.aside','.staging','node_modules','sessions','logs','cache','history','projects','skills','telemetry','uploads','shell-snapshots','file-history','__pycache__','vendor','dist','build','.github','secrets','credentials'}
def slug(value):
 return re.sub(r'[^a-z0-9_-]+','-',value.lower()).strip('-') or 'command'
def fields(text):
 if not text.lstrip().startswith('---'): return {},text
 parts=re.split(r'^---\s*$',text.lstrip(),maxsplit=2,flags=re.M)
 if len(parts)!=3: return {},text
 meta={}
 for line in parts[1].splitlines():
  m=re.match(r'^([\w-]+):\s*(.*?)\s*$',line)
  if m: meta[m[1]]=m[2].strip('"\'')
 return meta,parts[2].strip()
def walk(root, resources=False):
 for dp,dirs,files in os.walk(root,followlinks=False):
  dirs[:]=sorted(d for d in dirs if (d not in ignore or (resources and d=='skills')) and (not d.startswith('.') or (resources and d in ('.claude-plugin','.codex-plugin'))))
  yield Path(dp),dirs,sorted(files)
resource_cache={}
def copy_resources(plugin, direct, command_dir):
 source=command_dir if direct else plugin
 key=str(source.resolve())
 if key in resource_cache: return resource_cache[key]
 if not direct and source.is_relative_to(target): raise ValueError('recursive command import')
 dest=target/'resources'/f'{slug(source.name)}-{hashlib.sha256(key.encode()).hexdigest()[:12]}'
 dest.mkdir(parents=True,exist_ok=True)
 # Preserve relative layout of plugin resources; omit credentials, caches, symlinks and executables from package managers.
 for dp,dirs,files in walk(source, resources=True):
  dirs[:]=[d for d in dirs if not (dp/d).is_symlink()]
  for name in files:
   src=dp/name
   low=name.lower()
   if src.is_symlink() or low.startswith('.') or re.search(r'(secret|credential|token|password|private[_-]?key)',low) or src.suffix.lower() in ('.pem','.key','.p12','.pfx','.sqlite','.db') or low in ('config.json','settings.json','auth.json'): continue
   out=dest/src.relative_to(source)
   out.parent.mkdir(parents=True,exist_ok=True)
   if not out.exists() or src.read_bytes()!=out.read_bytes(): shutil.copy2(src,out)
 resource_cache[key]=dest
 return dest
entries=[]; seen=set(); used=set(); errors=[]
for provider,root,direct in roots:
 if not root.is_dir(): continue
 candidates=[]
 if direct: candidates=[root]
 else:
  for dp,dirs,_ in walk(root):
   if dp.name in ('commands','command','global_workflows','prompts'):
    candidates.append(dp); dirs[:]=[]
 for command_dir in candidates:
  plugin=command_dir.parent
  namespace=slug(plugin.name if not direct else provider)
  for dp,_,files in walk(command_dir):
   for name in files:
    src=dp/name
    if src.suffix.lower() not in ('.md','.toml') or src.stem.lower()=='readme' or src.is_symlink(): continue
    try:
     raw=src.read_bytes()
     if len(raw)>1024*1024: raise ValueError('file exceeds 1 MiB')
     text=raw.decode('utf-8-sig')
     if src.suffix.lower()=='.toml':
      meta=tomllib.loads(text); body=meta.get('prompt','')
     else: meta,body=fields(text)
     if str(meta.get('user-invocable','true')).lower()=='false' or not isinstance(body,str) or not body.strip(): continue
     rel=src.relative_to(command_dir)
     command=':'.join(slug(p) for p in rel.with_suffix('').parts)
     digest=hashlib.sha256(raw).hexdigest()
     identity=(command,digest)
     if identity in seen: continue
     resource_root=copy_resources(plugin,direct,command_dir)
     seen.add(identity)
     alias=f't3:{namespace}:{command}'
     if alias in used: alias=f'{alias}-{digest[:10]}'
     used.add(alias)
     folder=target/'files'/digest
     folder.mkdir(parents=True,exist_ok=True)
     original=folder/src.name
     if not original.exists(): original.write_bytes(raw)
     instruction=folder/'instructions.txt'
     if not instruction.exists(): instruction.write_text(body,encoding='utf-8')
     description=str(meta.get('description') or f'{provider} command: {command}').strip()[:300]
     hint=str(meta.get('argument-hint') or 'Arguments (optional)').strip()[:200]
     entries.append(dict(name=alias,description=description,hint=hint,file=str(instruction.relative_to(target)),original=str(original.relative_to(target)),source=str(src),sourceRoot=str(resource_root),originalSourceRoot=str(plugin),sha256=digest,provider=provider))
    except (OSError,ValueError,TypeError) as e: errors.append(f'{src}: {e}')
entries.sort(key=lambda e:e['name'])
with tempfile.NamedTemporaryFile(mode='w',encoding='utf-8',dir=target,delete=False) as f:
 json.dump({'version':1,'commands':entries},f,ensure_ascii=False,indent=2); f.write('\n'); tmp=f.name
os.replace(tmp,target/'catalog.json')
print(f'Imported {len(entries)} unique commands into {target}; {len(errors)} errors')
for error in errors: print(error)
from collections import Counter
print(dict(Counter(e['provider'] for e in entries)))
