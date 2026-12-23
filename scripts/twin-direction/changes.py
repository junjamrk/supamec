"""只导出本轮工作，保留检出时已存在的两个文档和目录页上的两行。实际索引保持不动。"""
from pathlib import Path
import hashlib
import os
import subprocess
import tempfile

base = 'f84341b85b7422e08e1e6a6659f7d530607b8147'
dest = Path('.audit/twin-direction/本轮.patch')
design = 'docs/design-2026-12'
readme = f'{design}/README.md'
prior = [f'{design}/10-architecture-gap-audit.md', f'{design}/11-verified-gaps-and-work-plan.md']
env = os.environ.copy()


def git(*args, data=None):
    return subprocess.check_output(['git', *args], input=data, env=env)


assert os.environ['MEC_NETWORK_DISABLED'] == '1'
assert Path.home().resolve().is_relative_to(Path('/private/tmp'))
assert git('rev-parse', 'HEAD').decode().strip() == base
assert git('branch', '--show-current').strip() == b'feat/twin-direction'
assert not git('diff', '--cached', '--name-only')
assert not dest.exists()
before = Path('.audit/twin-direction/1.1/before.patch')
with tempfile.TemporaryDirectory() as tmp:
    objects = Path(git('rev-parse', '--git-path', 'objects').decode().strip()).resolve()
    env.update(GIT_INDEX_FILE=str(Path(tmp)/'index'), GIT_OBJECT_DIRECTORY=tmp,
               GIT_ALTERNATE_OBJECT_DIRECTORIES=str(objects))
    git('read-tree', base)
    git('apply', '--cached', '--binary', '--whitespace=nowarn', '--include='+design+'/*', str(before))
    for name in [*prior, readme]:
        assert git('show', ':'+name) == Path(name).read_bytes(), name
    current = Path(readme).read_bytes()
    base_doc = git('show', base+':'+readme)
    assert current.startswith(base_doc)
    rows = current[len(base_doc):].splitlines(keepends=True)
    assert len(rows) == 3 and all(row.startswith(f'| {n}-'.encode()) for row, n in zip(rows, [10, 11, 12]))
    previous = base_doc + rows[0] + rows[1]
    git('read-tree', base)
    git('add', '--', *prior)
    blob = git('hash-object', '-w', '--stdin', data=previous).decode().strip()
    git('update-index', '--add', '--cacheinfo', '100644,'+blob+','+readme)
    start = git('write-tree').decode().strip()
    git('add', '-A', '--', 'clients', 'core', design, 'packs', 'scripts')
    end = git('write-tree').decode().strip()
    names = git('diff', '--name-only', '-z', start, end).decode().strip('\0').split('\0')
    assert not set(prior).intersection(names)
    assert all(name.startswith(('clients/', 'core/', design+'/', 'packs/', 'scripts/')) for name in names)
    assert readme in names and f'{design}/12-direction.md' in names
    assert [name for name in names if '/public/' in name] == ['clients/supamec-web/public/i18n.js']
    patch = git('diff', '--no-ext-diff', '--binary', '--full-index', start, end)
    git('diff', '--check', start, end)
    git('read-tree', start)
    git('apply', '--cached', '--check', '--binary', '-', data=patch)
    git('apply', '--cached', '--binary', '-', data=patch)
    assert git('write-tree').decode().strip() == end
    for name in names:
        assert git('show', ':'+name) == Path(name).read_bytes(), name
    print('正向应用后与当前文件逐字节核对一致', len(names), end)
    git('apply', '--cached', '--reverse', '--binary', '-', data=patch)
    assert git('write-tree').decode().strip() == start
    assert git('show', ':'+readme) == previous
    for name in prior:
        assert git('show', ':'+name) == Path(name).read_bytes(), name
    print('临时索引反向核对一致，保留 10、11 和目录对应的两行', start)
    print('排除 .audit 和 output。实际索引未暂存。')
    with dest.open('xb') as f:
        f.write(patch)
    print('文件', dest, '字节', len(patch), 'SHA256', hashlib.sha256(patch).hexdigest())
