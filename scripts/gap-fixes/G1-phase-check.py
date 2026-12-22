"""只读核对原始结果。Mac 单场景按 codex2-repeat.md 使用同一构建的新标签。"""
from pathlib import Path
import csv
import sys

root = Path(sys.argv[1])
base = Path('.audit/session-model')


def rows(file, count=None):
    with file.open() as data:
        records = list(csv.DictReader(data, delimiter='\t'))
    if count is not None:
        assert len(records) == count, file
    return records


for group in ['units', 'web', 'mac']:
    for attempt in [root, root / '复跑']:
        log = attempt / (group + '.log')
        if log.is_file() and log.read_text().rstrip().endswith('退出码 0'):
            if group == 'units':
                assert all(row['exit'] == '0' for row in rows(attempt / 'units/results.tsv', 60))
            print(log, '退出码 0')
            break
    else:
        raise RuntimeError(group)

reg = Path((root / '回归路径.txt').read_text().splitlines()[0])
tag = (reg / 'tag').read_text().strip()
assert (base / f'codex2-paper-{tag}.json').is_file()
for file, count in [(base / f'codex2-{tag}.tsv', 13), (base / f'codex2-{tag}-verify/result.tsv', 93)]:
    for record in rows(file, count):
        assert record['exit'] == '0', record
    print(file, count, '项通过')

mac = base / f'codex2-mac-{tag}'
scenarios = {}
for record in rows(mac / 'result.tsv', 82):
    key = record['scenario'], record['language']
    assert key not in scenarios
    scenarios[key] = record['exit']
print('原生首轮', mac, '通过', list(scenarios.values()).count('0'), '共', len(scenarios))
extra = root / '补跑路径.txt'
if extra.exists():
    for label in extra.read_text().splitlines():
        assert label.startswith(str(mac) + '-check-')
        for record in rows(Path(label) / 'result.tsv'):
            key = record['scenario'], record['language']
            assert key in scenarios, key
            print('同构建复跑', *key, record['exit'], label)
            if record['exit'] == '0':
                output = (Path(label) / ('-'.join(key) + '.txt')).read_text()
                assert 'PASS native window' in output or 'PASS skill access labels' in output
                if key[0] == 'interactions':
                    assert 'Interaction checks: 14 of 14 passed' in output
            scenarios[key] = record['exit']
failed = [key for key, code in scenarios.items() if code != '0']
assert not failed, failed
print('Mac 82 项均有退出码 0 的记录。首轮失败仍保留。')
