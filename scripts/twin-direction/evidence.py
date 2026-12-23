"""逐份检查累计补丁、未提交文件、受保护的客户端范围和单元证据。"""
import csv
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile

root = Path('.audit/twin-direction')
doc = Path('docs/design-2026-12/12-direction.md')
base = 'f84341b85b7422e08e1e6a6659f7d530607b8147'
log = root.with_suffix('.tsv')
units = [f'{i}.{j}' for i, n in enumerate([5, 4, 3, 3], 1) for j in range(1, n+1)]
pending = {'1.5', '3.3', '4.3'}
indices = {'1.4':'边界.md', '1.5':'原型.md', '2.1':'结果.md'}
env = os.environ.copy()


def git(*args):
    return subprocess.check_output(['git', *args], env=env)


def links(index):
    for target in re.findall(r'\]\(([^)]+)\)', index.read_text()):
        if '://' in target or target.startswith('#'):
            continue
        path = index.parent / target.split('#', 1)[0]
        assert path.exists(), (index, path)


def documents():
    trees = git('worktree', 'list', '--porcelain', '-z').decode().split('\0')
    originals = [Path(line[9:]) / doc for line in trees
                 if line.startswith('worktree ') and Path(line[9:]).name == 'narwhal']
    assert len(originals) == 1, '原始方向文档需要本轮的 narwhal 工作树'
    original = originals[0]
    text = doc.read_text()
    before, after = text.split('### 本轮验收\n')
    assert before + '## 9.' + after.split('## 9.', 1)[1] == original.read_text()
    table = re.findall(r'^\| (\d\.\d) \| (VERIFIED|待本人|BLOCKED) \|', after, re.M)
    assert table == [(u, '待本人' if u in pending else 'VERIFIED') for u in units]
    assert log.read_bytes().splitlines()[0] == Path('.audit/gap-fixes.tsv').read_bytes().splitlines()[0]
    with log.open() as file:
        rows = list(csv.DictReader(file, delimiter='\t', quoting=csv.QUOTE_NONE))
    for row in rows:
        assert None not in row and all(row.values()) and Path(row['evidence']).is_file(), row
    for u, status in table:
        assert any(r['phase'] == u and status in r['result'] for r in rows), u
        links(root / u / indices.get(u, '核查.md'))
        assert f'](../../.audit/twin-direction/{u}/)' in after
    for path in [doc, root / '验收.md', Path('scripts/twin-direction/README.md'),
                 *(root / f'step{step}' / '阶段说明.md' for step in range(1, 5))]:
        links(path)
    print('方向文档仅增补第 8 节。验收表、追加日志、15 份说明、复跑方法和各阶段的本地链接核对通过。记录', len(rows))


def raw():
    index = root / '原始输出.md'
    links(index)
    seen = []
    for row in index.read_text().splitlines():
        if not re.match(r'^\| \d\.\d ', row):
            continue
        unit = row.split()[1]
        seen.append(unit)
        links_in_row = re.findall(r'\[([^]]+)\]\(([^)]+)\)', row)
        assert all(path.startswith(unit + '/') for _, path in links_in_row)
        patch, red, green, types, module = [root / path for _, path in links_in_row]
        assert patch == root / unit / 'before.patch'
        prior, after, typed, affected = [p.read_text().splitlines() for p in (red, green, types, module)]
        assert prior[-1] == '退出码 1' and after[-1] == '退出码 0', unit
        assert prior[1].split()[:2] == after[1].split()[:2] and prior[2] != after[2], unit
        assert typed[1].strip() == 'npm run typecheck' and typed[-1] == '退出码 0', unit
        assert affected[1].startswith('node --test ')
        info = dict(re.findall(r'^ℹ (\w+) (\d+)$', '\n'.join(affected), re.M))
        assert all(info[k] == '0' for k in ['cancelled', 'skipped', 'todo']), unit
        assert int(info['tests']) == int(info['pass']) + int(info['fail']), unit
        counts = info['pass'] + '/' + info['tests']
        assert links_in_row[-1][0] == counts, (unit, counts)
        if info['fail'] != '0':
            assert affected[-1] == '退出码 1' and info['fail'] == '1', unit
            assert 'chief-proactivity.test.ts:800:' in '\n'.join(affected), unit
        else:
            assert affected[-1] == '退出码 0', unit
        print(unit, prior[1].split()[1], '改前 1，改后 0，类型 0，关联模块', counts, affected[-1])
    assert seen == units


def protected():
    web = 'clients/supamec-web/public/'
    native = 'clients/supamec-mac/Sources/SupaMecClient/'
    files = {web+'i18n.js', native+'Resources/SessionResources.json'}
    actual = set(git('diff','--name-only',base,'--',web,native).decode().splitlines())
    actual.update(git('ls-files','--others','--exclude-standard','--',web,native).decode().splitlines())
    assert actual == files, actual
    for name in sorted(files):
        prior = git('show',base+':'+name).decode()
        assert prior.count('5 秒内可撤回') == 2
        assert prior.replace('5 秒内可撤回','60 秒内可撤回').encode() == Path(name).read_bytes(), name
        print('仅改两处倒计时文字',name)


def patches():
    with tempfile.TemporaryDirectory() as tmp:
        objects = Path(git('rev-parse','--git-path','objects').decode().strip()).resolve()
        env.update(GIT_INDEX_FILE=str(Path(tmp)/'index'), GIT_OBJECT_DIRECTORY=tmp,
                   GIT_ALTERNATE_OBJECT_DIRECTORIES=str(objects))
        previous = b''
        differences = []
        inventories = []
        unchanged = []
        for u in units:
            patch = root / u / 'before.patch'
            git('read-tree',base)
            git('apply','--cached','--binary','--whitespace=nowarn',str(patch))
            git('apply','--cached','--reverse','--check',str(patch))
            saved = git('show',':'+str(log))
            assert saved.startswith(previous) and log.read_bytes().startswith(saved), u
            previous = saved
            if not unchanged:
                files = git('diff','--cached','--name-only',base,'--','docs/design-2026-12','output').decode().splitlines()
                unchanged = [p for p in files if p != str(doc)]
                assert any('10-architecture' in p for p in unchanged)
                assert any('11-verified' in p for p in unchanged)
                assert any('README.md' in p for p in unchanged)
            for path in unchanged:
                try:
                    assert git('show',':'+path) == Path(path).read_bytes(), (u,path)
                except AssertionError as error:
                    differences.append(error)
            inventory = dict()
            for path in git('ls-files','--','output').decode().splitlines():
                inventory[path] = git('rev-parse',':'+path).decode().strip()
                if not inventories or inventories[-1].get(path) != inventory[path]:
                    print(u, '档案版本', path, inventory[path])
            inventories.append(inventory)
            print(u,hashlib.sha256(patch.read_bytes()).hexdigest(),'可从基线应用且可逆，日志为前缀，档案文件数',len(inventory))
        print('核对过的原文件与设计指针',*unchanged,sep='\n')
        active = {str(p):git('hash-object',str(p)).decode().strip() for p in Path('output').rglob('*') if p.is_file()}
        assert inventories[-1] == active
        earliest = next(i for i in range(len(units)) if all(inv == active for inv in inventories[i:]))
        print('当前档案与该单元及其后每份快照逐个文件相同', units[earliest])
        if differences:
            print('先前快照与当前不同',len(differences))
            for error in differences:
                print(error)
            raise differences[0]


assert git('branch','--show-current').strip() == b'feat/twin-direction'
assert git('rev-parse','HEAD').decode().strip() == base
assert not git('diff','--cached','--name-only')
git('diff','--check',base)
print('当前分支与起点正确，没有暂存或提交改动。')
documents()
raw()
protected()
patches()
