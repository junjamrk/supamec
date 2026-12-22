"""只对比额外检查的错误，四个必过文件仍须逐项退出 0。"""
from pathlib import Path
import re
import sys

root = Path(sys.argv[1] if len(sys.argv) > 1 else '.audit/gap-fixes/G1')

def errors(path):
    lines = path.read_text().splitlines()
    out = []
    for i, line in enumerate(lines):
        if line.startswith('test at '):
            signature = next(s.strip() for s in lines[i+2:] if s.strip())
            at = next(re.search(r'core/test/[^)]+', s).group() for s in lines[i+2:] if '/core/test/' in s)
            out.append((line[8:], re.sub(r' \([.0-9]+ms\)$', '', lines[i+1]), signature, at))
    count = int(next(s.split()[-1] for s in lines if s.startswith('ℹ fail ')))
    assert count == len(out)
    return out

for path in sorted((root/'base-modules').glob('*.log')):
    before, after = errors(path), errors(root/'related'/path.name)
    assert before
    print(path.name, '基准失败', len(before), '复跑失败', len(after))
    for error in after:
        print(*error)
        assert error in before
    if path.name == 'eval-harness-v3.log':
        assert not after
