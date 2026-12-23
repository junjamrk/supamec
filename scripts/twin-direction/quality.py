"""离线核对本轮脚本的语法，另行运行实际验收和产品的类型检查。"""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
import sys
from pathlib import Path
import subprocess

assert os.environ['MEC_NETWORK_DISABLED'] == '1'
assert Path.home().resolve().is_relative_to(Path('/private/tmp'))
root = Path('scripts/twin-direction')
paths = sorted(p for p in root.rglob('*') if p.suffix in {'.sh', '.mjs', '.py'})
paths += [Path(p) for p in subprocess.check_output(
    ['git', 'ls-files', '-m', '-o', '--exclude-standard', '--', 'clients/supamec-web/prototype',
     'core/runtime/programs', 'scripts/connect-reading', 'scripts/session-model'],
    text=True,
).splitlines() if p.endswith(('.mjs', '.js'))]


def check(path):
    if path.suffix == '.py':
        compile(path.read_text(), str(path), 'exec')
    else:
        cmd = ['bash', '-n'] if path.suffix == '.sh' else ['node', '--check']
        subprocess.run([*cmd, str(path)], check=True)
    return path.suffix


with ThreadPoolExecutor(max_workers=4) as pool:
    print('语法通过', dict(Counter(pool.map(check, paths))))
subprocess.run(['git', 'diff', '--check', 'f84341b'], check=True)
print('基线差异格式核对通过')

# 传入冻结清单时，检查验收中的实际产品、构建和旧回归文件仍与当前工作区相同。
# 第 8 节的状态和专项验收器在归档后还会追加，逐个列出。
if len(sys.argv) > 1:
    snapshot = Path(sys.argv[1])
    frozen = dict(row.split('\t')[::-1] for row in snapshot.read_text().splitlines())
    raw = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard',
                                   '--', '.', ':!.audit', ':!output'])
    active = {os.fsdecode(p) for p in raw.split(b'\0') if p and Path(os.fsdecode(p)).exists()}
    now = {name: hashlib.sha256(Path(name).read_bytes()).hexdigest() for name in sorted(active)}
    changed = {name for name in set(frozen) | active if frozen.get(name) != now.get(name)}
    product = {name for name in frozen if name.startswith(('core/', 'packs/', 'clients/', 'scripts/gap-fixes/'))
               or name == 'scripts/twin-direction/phase.py'}
    print('清单', snapshot, '冻结', len(frozen), '当前', len(now), '同版产品、客户端、包和核心验收器', len(product - changed))
    for name in sorted(changed):
        print('增加' if name not in frozen else '移除' if name not in active else '改动', name)
    assert all(name.startswith('scripts/twin-direction/') or name == 'docs/design-2026-12/12-direction.md'
               for name in changed), changed
    assert not product.intersection(changed)
    print('冻结时的产品、包、客户端、核心测试和旧验收器均与当前工作区相同。')
