"""重数原始记录。原有的 verify 和 mac 驱动即使有失败也可能返回 0。"""
import csv
from pathlib import Path
import re
import sys

stage = Path('.audit/twin-direction') / ('step' + sys.argv[1])
repeat = Path(sys.argv[2]) if len(sys.argv)>2 else stage
errors = []

def read(table):
    with table.open() as f:
        return list(csv.DictReader(f, delimiter='\t'))

def assert_set(title, expected, rows, by, ok):
    seen = {by(r) for r in rows}
    bad = [by(r) for r in rows if not ok(r)]
    print(title, '通过',len(rows)-len(bad),'总数',len(rows),'未过', '、'.join(bad) or '无')
    if len(seen)!=len(rows) or (len(rows)!=expected if isinstance(expected,int) else expected!=seen):
        print('缺少或多出', expected if isinstance(expected,int) else sorted(expected ^ seen))
        errors.append(title)
    if bad: errors.append(title)

def basic():
    for label in ['G20-runtime','G20-acp','gallery']:
        line=(stage/(label+'.log')).read_text().strip().splitlines()[-1]
        print(label, line)
        if not line.endswith('退出码 0'): errors.append(label)
    rows=read(stage/'core/results.tsv')
    assert_set('核心文件', {str(p) for p in Path('core/test').rglob('*.test.ts')}, rows, lambda r:r['文件'],
               lambda r: int(r['总计'])>0 and r['总计']==r['通过'] and all(r[k]=='0' for k in ['退出码','失败','取消','跳过','待办']))
    print('核心用例通过',sum(int(r['通过']) for r in rows),'总数',sum(int(r['总计']) for r in rows))
    assert_set('阅读',60,read(stage/'units/results.tsv'),lambda r:r['name'],lambda r:r['exit']=='0')
    for name,count in [('web',7),('mac',4)]:
        rows=(stage/(name+'.tsv')).read_text().splitlines()
        assert_set(name,count,rows,lambda r:r.split('\t')[1],lambda r:r.startswith('0\t'))

def older():
    rows=(repeat/'regression.tsv').read_text().splitlines()
    assert_set('旧入口',5,rows,lambda r:r.split('\t')[1].split()[-1],lambda r:r.startswith('0\t'))
    [folder,journeys,verify,mac]=(repeat/'回归路径.txt').read_text().splitlines()
    for path in [folder,journeys,verify,mac]: print(path)
    expected={'2','2dock','3','4','5','5catalog','6','7','7cron','8','8skill','9-zh','9-en'}
    assert_set('操作旅程',expected,read(repeat/Path(journeys).name),lambda r:r['step'],lambda r:r['exit']=='0')
    assert_set('会话验证',{p.name for p in Path('scripts/session-model').glob('verify-*.mjs')},
               read(repeat/(Path(verify).parent.name+'.tsv')),lambda r:r['script'],lambda r:r['exit']=='0')
    source=Path('scripts/session-model/verify-native.mjs').read_text()
    scenarios=set(re.findall(r'[a-z-]+',source.split('const scenarios = [')[1].split(']')[0]))
    scenarios.update(['wide','compact-light','dark','compact-dark','switch'])
    assert_set('原生回归',{k+'-'+lang for k in scenarios for lang in ('zh','en')},
               read(repeat/(Path(mac).parent.name+'.tsv')),lambda r:r['scenario']+'-'+r['language'],lambda r:r['exit']=='0')
basic()
if (repeat/'回归路径.txt').exists(): older()
else:
    print('旧入口仍待收齐')
    errors.append('旧入口')
print('未全过的分组', '、'.join(errors) or '无')
sys.exit(int(bool(errors)))
