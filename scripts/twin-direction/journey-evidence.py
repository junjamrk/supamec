"""原 proof.py 碰到失败会退出。另对每个旅程执行原来的整组断言，逐一报告，失败仍返回非零。"""
from pathlib import Path
import os
import sys
import textwrap
import traceback

directory = Path(sys.argv.pop(1)).resolve()
assert directory.parent == Path('/private/tmp') and directory.name.startswith('codex2.')
source = directory / 'proof.py'
assert os.environ.get('MEC_NETWORK_DISABLED') == '1'
assert source.read_bytes() == Path('.audit/session-model/codex2-tools/proof.py').read_bytes()
header, rest = source.read_text().split('for record in records:\n')
checks, summary = rest.split('assert len(work)==len(states)==len(homes)==13')
context = {'__file__': str(source)}
exec(compile(header, str(source), 'exec'), context)
failed = []
for record in context['records']:
    context['record'] = record
    try:
        exec(compile('\n'*(header.count('\n')+1)+textwrap.dedent(checks), str(source), 'exec'), context)
    except Exception:
        print('原检查未通过', record['step'], flush=True)
        traceback.print_exc(limit=2)
        failed.append(record['step'])
try:
    exec('assert len(work)==len(states)==len(homes)==13', context)
except AssertionError:
    print('整组的独立状态断言未通过，入表的记录数为', len(context['out']))
    failed.append('独立状态')
# 另外按原始记录独立核对每个进程的目录，即使某条功能检查已报错。
import re
states = []
for record in context['records']:
    content=(Path('.audit/session-model')/record['evidence']).read_text()
    home=re.search(r'^Started \S+ (h\.[a-zA-Z0-9]+)',content,re.M)[1]
    work,state=re.search(r'Core state (session-check-[^ ]+) (supamec-demo-[^\s]+)',content).groups()
    assert (directory/home/'tmp'/work/state/'state/super-agent.sqlite').is_file()
    states.append([home,work,state])
assert len(states)==13 and all(len(set(p))==13 for p in zip(*states))
print('直接核实了 13 份独立临时目录、工作区和状态库。原入口退出码单列。')
print('共检查', len(context['records']), '条旅程，未通过', '、'.join(failed) or '无')
sys.exit(int(bool(failed)))
