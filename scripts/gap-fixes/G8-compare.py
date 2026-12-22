"""将各次主机生成的两个不同子会话 UUID 一一对应，再比较原失败的全部内容。"""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import uuid

root, before, after, *others = map(Path, sys.argv[1:])
files = [row.split()[0] for row in (before / 'results.tsv').read_text().splitlines()[1:]]
module = 'v4-e2e-integration'
files.remove(module)
subprocess.run([sys.executable, Path(__file__).with_name('G6-stacks.py'), root, before, after, *files], check=True)

with tempfile.TemporaryDirectory() as tmp:
    first = None
    for index, folder in enumerate([before, after, *others]):
        output = (folder / (module + '.log')).read_text()
        assert '2 !== 0' in output
        item = json.loads(re.search(r'AssertionError \[ERR_ASSERTION\]: (\{.*\})', output)[1])
        ids = [v['childSessionId'] for k, v in item['pending'] if k == 'child_completed']
        assert len(ids) == len(set(ids)) == 2
        for key in ids:
            assert key.startswith('sess_') and uuid.UUID(key[5:]).version == 4
        if first is None:
            first = ids
        print(folder, '子会话 UUID 对照', list(zip(ids, first)), flush=True)
        for source, target in zip(ids, first):
            output = output.replace(source, target)
        current = Path(tmp) / str(index)
        current.mkdir()
        (current / (module + '.log')).write_text(output)
        if index:
            subprocess.run([sys.executable, Path(__file__).with_name('G1-module-compare.py'),
                            Path(tmp) / '0', current, module], check=True)
