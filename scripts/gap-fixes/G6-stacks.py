"""只在临时副本里重定位同一行源码的栈帧。原始日志、断言和测试文件保留原样。"""
import difflib
import functools
from pathlib import Path
import re
import subprocess
import sys
import tempfile

root, before, after = [Path(arg).resolve() for arg in sys.argv[1:4]]
current = Path.cwd().resolve()
frame = re.compile(re.escape(root.as_uri()) + r"/(core/[\w./-]+\.ts):(\d+):(\d+)")


@functools.lru_cache(maxsize=None)
def positions(path):
    old = (root / path).read_text().splitlines()
    new = (current / path).read_text().splitlines()
    if path.startswith('core/test/'):
        assert old == new, path
    return {i + k + 1: j + k + 1
            for i, j, size in difflib.SequenceMatcher(None, old, new, autojunk=False).get_matching_blocks()
            for k in range(size)}


def relocate(match):
    path, line, column = match.groups()
    same_line = positions(path)[int(line)]
    if same_line != int(line):
        print(path, line, '→', same_line, (current / path).read_text().splitlines()[same_line - 1].strip(), flush=True)
    return f"{current.as_uri()}/{path}:{same_line}:{column}"


with tempfile.TemporaryDirectory() as tmp:
    modules = sys.argv[4:] or [row.split()[0] for row in (before / 'results.tsv').read_text().splitlines()[1:]]
    for name in modules:
        log = name + '.log'
        (Path(tmp) / log).write_text(frame.sub(relocate, (before / log).read_text()))
    subprocess.run([sys.executable, Path(__file__).with_name('G1-module-compare.py'), tmp, after, *modules], check=True)
