"""用同一份检查交替复跑两版，逐份核对请求体、估算输入和价格。"""
import json
from pathlib import Path
from statistics import median
import subprocess
import sys

before, out = (Path(s).resolve() for s in sys.argv[1:])
out.mkdir()
for script in ['G5.mjs', 'G17.mjs']:
    path = Path('scripts/gap-fixes', script)
    assert (before / path).read_bytes() == path.read_bytes()

samples = {'改前': [], '改后': []}
for i in range(1, 6):
    for label, root, code in [('改前', before, 1), ('改后', Path.cwd(), 0)][::1 if i % 2 else -1]:
        dest = out / f'{label}-{i}'
        cmd = ['bash', 'scripts/gap-fixes/G1-isolate.sh', 'node', 'scripts/gap-fixes/G17.mjs', str(dest)]
        result = subprocess.run(cmd, cwd=root, capture_output=True, text=True)
        text = result.stdout + result.stderr
        dest.with_suffix('.log').write_text(' '.join(cmd) + '\n' + text + f'退出码 {result.returncode}\n')
        assert result.returncode == code, text[-500:]
        for k, n in dict(tests=8, fail=7 if code else 0, skipped=0, todo=0, cancelled=0).items():
            assert f'ℹ {k} {n}\n' in text, text[-500:]
        for source in ['未报', 'report', 'zero']:
            raw = (dest / f'{source}.jsonl').read_bytes()
            assert len(raw.splitlines()) == 12
            ref = '每批2' if code or source == '未报' else '每批9'
            assert raw == (out / '改前-1' / f'{ref}.jsonl').read_bytes()
            if source == '未报':
                assert raw == (out / '改前-1' / '未报.jsonl').read_bytes()
        measured = json.loads((dest / 'report-计价.json').read_text())
        assert len(measured['changes']) == (4 if code else 0)
        samples[label].append(measured)
        print(i, label, '输入', measured['input'], '缓存', measured['cached'], '折扣价', measured['discount'])
for label, runs in samples.items():
    for name in ['input', 'cached', 'discount', 'full']:
        values = [r[name] for r in runs]
        print(label, name, '中位', median(values), '范围', min(values), max(values))
a, b = [median(x['discount'] for x in group) for group in samples.values()]
assert b < a
print('每次 12 步，未报缓存的请求均与旧版相同。每百万输入 1 美元、缓存读 0.1 美元，估计输入费变化 %.2f%%' % ((b / a - 1) * 100))
