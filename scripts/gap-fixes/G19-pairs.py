"""交替运行两版，汇总前 20 轮的中位数和范围，保留逐次证据。"""
import csv
import json
from pathlib import Path
import runpy
from statistics import median
import subprocess
import sys

check = runpy.run_path(str(Path(__file__).with_name('G19-check.py')))
base, target, tokenizer = (Path(x).resolve() for x in sys.argv[1:])
target.mkdir()
script = Path('scripts/gap-fixes/G19.mjs')
assert script.read_bytes() == (base / script).read_bytes()
labels = ['41efadb', '现版']
samples = {label: [] for label in labels}
rounds = {label: [] for label in labels}
for i in range(1, 6):
    directory = target / str(i)
    directory.mkdir()
    for label in labels[::1 if i % 2 else -1]:
        cmd = ['bash', 'scripts/gap-fixes/G1-isolate.sh', 'node', str(script), str(directory / label), str(tokenizer)]
        result = subprocess.run(cmd, cwd=base if label == labels[0] else Path.cwd(), text=True, capture_output=True)
        text = result.stdout + result.stderr
        (directory / (label + '.log')).write_text(' '.join(cmd) + '\n' + text + f'退出码 {result.returncode}\n')
        assert result.returncode == 0, text[-800:]
        rows = check['read_rows'](directory / label / '轮次.jsonl')
        rounds[label].append(rows[:20])
        print('组', i, label, '完成', len(rows), '轮', flush=True)
    for label, sample in zip(labels, check['check_pair'](directory)):
        sample['wirePrice'] = round((sample['wire'] - 0.9 * sample['wireCached']) / 1e6, 9)
        samples[label].append(sample)

def write_table(file, fields, rows):
    with (target / file).open('w') as f:
        table = csv.writer(f, delimiter='\t', lineterminator='\n')
        table.writerow(fields)
        table.writerows(rows)

names = {'input': '输入', 'cached': '共同前缀', 'price': '折扣美元', 'full': '全价美元',
         'wire': '完整报文', 'wireCached': '报文前缀', 'wirePrice': '报文顺序折扣美元',
         'estimate': 'G5估算输入', 'retained': '历轮上下文', 'output': '输出', 'first': '首次压缩轮'}
totals = []
for label in labels:
    for field, title in names.items():
        values = [r[field] for r in samples[label]]
        totals.append([label, title, median(values), min(values), max(values)])
        print(*totals[-1])
write_table('汇总.tsv', ['版本', '项目', '中位数', '最小值', '最大值'], totals)
columns = ['input', 'cached', 'price', 'full', 'retained', 'water', 'wire', 'wireCached', 'estimate']
per_turn = []
for n in range(20):
    for label in labels:
        records = [series[n] for series in rounds[label]]
        per_turn.append([n+1, label] + [median(r[k] for r in records) for k in columns])
write_table('逐轮.tsv', ['轮次', '版本'] + [names.get(k, '压缩水位计数') for k in columns], per_turn)
for field in ['input', 'price', 'wirePrice', 'retained', 'first']:
    diff = [b[field] - a[field] for a, b in zip(*samples.values())]
    print(names[field], '配对差中位数及范围', *[round(v, 9) for v in [median(diff), min(diff), max(diff)]])
print('通过。每组均核对实际检索、请求、收据、两档费用、首次压缩和下一轮使用的摘要。')
