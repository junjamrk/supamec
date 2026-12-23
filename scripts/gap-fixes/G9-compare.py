"""对照执行位置和失败内容。只对齐两次临时库各自产生的一个折叠节点 ID。"""
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from uuid import UUID

root, before, after = map(Path, sys.argv[1:])
files = [row.split()[0] for row in (before / 'results.tsv').read_text().splitlines()[1:]]
name = 'v4-agy-harness2-evolution.log'
with tempfile.TemporaryDirectory() as tmp:
    first = (before / name).read_text()
    last = (after / name).read_text()
    ids = []
    for output in [first, last]:
        (node,) = re.findall(r'Error: Summary node not found: sum_([0-9a-f-]+)\n', output)
        assert UUID(node).version == 4
        ids.append(node)
    print('两次节点号', ids, flush=True)
    for item in files:
        log = item + '.log'
        text = first.replace(ids[0], ids[1]) if log == name else (before / log).read_text()
        (Path(tmp) / log).write_text(text)
    subprocess.run([sys.executable, Path(__file__).with_name('G6-stacks.py'), root, tmp, after, *files], check=True)
