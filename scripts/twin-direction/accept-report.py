"""从原日志核对专项复跑。避免只数结果表，或把半次运行误认作成功。"""
from collections import Counter
import csv
from pathlib import Path
import struct
import sys

root = Path('.audit/twin-direction')
run = root / sys.argv[1]
assert run.parent == root and run.name.startswith('专项.'), run
expected = {
    '1.1': 3, '1.2': 4, '1.3': 3, '1.4': 5, '1.5': 2,
    '2.1': 2, '2.2': 4, '2.3': 3, '2.4': 3,
    '3.1': 2, '3.2': 4, '3.3': 2,
    '4.1': 3, '4.2': 4, '4.3': 3,
}
screens = {
    ('1.5', '原型'): {'会话标记', '真实会话关闭'},
    ('3.3', '原型'): {'接入', '窄窗口', '试答拒绝', '贴密钥之前', '首次问答'},
    ('4.3', '画布'): {'线索画布'},
    ('4.3', '拖放连线'): {'需要你', '删线', '成组派工', '进展依据'},
    ('4.3', '账本与回执'): {'发你了', '回环线索', '核对派工'},
}
homes, seen, failed = set(), set(), []
counts = Counter()
with (run / '结果.tsv').open() as file:
    header, *rows = csv.reader(file, delimiter='\t')
    assert header == ['单元', '检查', '退出码', '证据']
for unit, name, status, path in rows:
    assert unit in expected and (unit, name) not in seen, (unit, name)
    seen.add((unit, name))
    counts[unit] += 1
    log = root / unit / run.name / (name + '.log')
    assert str(log) == path
    lines = log.read_text().splitlines()
    assert lines[1].startswith('node scripts/twin-direction/') and '.mjs' in lines[1], path
    assert lines[2].startswith('临时目录 /tmp/supamec-twin.') and lines[2] not in homes, path
    homes.add(lines[2])
    assert lines[-1] == '退出码 ' + status, path
    if status != '0':
        failed.append((unit, name, status))
        continue
    if (unit, name) in screens:
        pictures = list((log.parent / name).glob('*.png'))
        assert {p.stem for p in pictures} == screens[unit, name], pictures
        for picture in sorted(pictures):
            data = picture.read_bytes()
            assert data[:8] == b'\x89PNG\r\n\x1a\n' and data[-8:-4] == b'IEND', picture
            width, height = struct.unpack('>II', data[16:24])
            assert width and height, picture
            print(unit, name, picture.name, width, height)
for u, n in expected.items():
    print(u, '收齐', counts[u], '应有', n)
print('单元', len(counts), '记录', len(rows), '独立临时目录', len(homes), '未过', failed or '无')
assert counts == expected and not failed, (counts, failed)
