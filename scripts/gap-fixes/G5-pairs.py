"""在两版上交替运行同一入口。旧版保留原断言失败，每轮都核对原有滑动行为。"""
import json
from pathlib import Path
import subprocess
import sys

before, output = map(Path, sys.argv[1:])
output.mkdir(parents=True, exist_ok=False)
check = Path('scripts/gap-fixes/G5.mjs')
assert check.read_bytes() == (before / check).read_bytes()
data = {}
for i in range(1, 6):
    for label, root, code in [('原版', before, 1), ('现版', Path.cwd(), 0)][::(1 if i % 2 else -1)]:
        cmd = ['bash', 'scripts/gap-fixes/G1-isolate.sh', 'node', str(check)]
        result = subprocess.run(cmd, cwd=root, text=True, capture_output=True)
        text = result.stdout + result.stderr
        (output / f'{label}-{i}.log').write_text(' '.join(cmd) + '\n' + text + f'退出码 {result.returncode}\n')
        assert result.returncode == code, text[-400:]
        rows = [json.loads(s) for s in result.stdout.splitlines() if s.startswith('{"长度倍数"')]
        assert len(rows) == 27
        if code:
            assert '默认仅在四次一级批量压缩时改写旧消息' in text
            assert all(r['changes'] == [[n+4, ['read_'+str(n)]] for n in range(1,9)] for r in rows)
        print(i, label, '输入', rows[0]['input'], '缓存', rows[0]['cached'], '折扣价', rows[0]['discount'], '全价', rows[0]['full'])
        assert data.setdefault(label, rows) == rows

for a,b in zip(data['原版'], data['现版']):
    if b['每批'] != '默认':
        continue
    assert b['discount'] < a['discount'] and b['full'] > a['full']
    print('长度倍数',b['长度倍数'], '折扣价变动 %.2f%%'%((b['discount']/a['discount']-1)*100),
          '全价变动 %.2f%%'%((b['full']/a['full']-1)*100))
print('五次交替复跑，三种输出长度和九档设定结果分别一致。')
