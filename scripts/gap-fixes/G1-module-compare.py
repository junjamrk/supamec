"""逐项比较整文件测试的原有失败，不把无新增失败计为该文件通过。"""
from pathlib import Path
import re
import sys


def failures(path):
    lines = path.read_text().splitlines()
    result = []
    for index, line in enumerate(lines):
        if not line.startswith('test at '):
            continue
        name = re.sub(r' \([.0-9]+ms\)$', '', lines[index + 1])
        details = []
        for item in lines[index + 2:]:
            if '/core/test/' in item:
                where = re.search(r'core/test/[^)]+', item).group()
                break
            if item.strip():
                details.append(item.strip())
        else:
            raise ValueError(name)
        result.append((name, where, ' '.join(details)))
    expected = next(int(line.split()[-1]) for line in lines if line.startswith('ℹ fail '))
    assert len(result) == expected, path
    return result


for module in sys.argv[3:]:
    before, after = [failures(Path(folder) / (module + '.log')) for folder in sys.argv[1:3]]
    print(module, '基准失败', len(before), '现版失败', len(after))
    for issue in after:
        print(*issue)
        assert issue in before, issue
