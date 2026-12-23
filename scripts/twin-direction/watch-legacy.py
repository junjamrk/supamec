"""附加场景。只在临时夹具中指定一个关注群，保留原来的默认场景和所有断言。"""
from concurrent.futures import ThreadPoolExecutor
import difflib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

root = Path.cwd()
cases = ('brief-notes day depth draft echo estimate history limits mixed mute-flight oversized '
         'receipts wait window-mute window-references window mixed-compared').split()
selected = sys.argv[1:] or cases
assert set(selected) <= set(cases) and len(set(selected)) == len(selected)
assert os.environ.get('MEC_NETWORK_DISABLED') == '1'
assert Path.home().resolve().is_relative_to(Path('/private/tmp'))
evidence = root / '.audit/twin-direction/2.2/关注群复验'
out = Path(tempfile.mkdtemp(dir=evidence, prefix='已关注-'))
print(out, flush=True)


def insert(stage, name, at, code):
    p = stage / name
    original = p.read_text()
    assert original.count(at) == 1
    copy = original.replace(at, code + at)
    delta = ''.join(difflib.unified_diff(original.splitlines(True), copy.splitlines(True), name, name))
    assert not any(row.startswith('-') and not row.startswith('---') for row in delta.splitlines())
    assert copy.replace(code, '') == original
    with (out/'仅增关注.patch').open('a') as f:
        f.write(delta)
    p.write_text(copy)


def run(name):
    script = name if name != 'mixed-compared' else 'mixed'
    args = ['--compare-reading'] if script != name else []
    cmd = ['bash','scripts/twin-direction/run.sh',str(out.relative_to(root/'.audit/twin-direction')),name,
           'env','MEC_TEST_LOOPBACK_PI=1','bash','-c','cd "$1" && shift && exec node "$@"','_',str(stage),
           f'scripts/connect-reading/check-{script}.mjs', *args]
    result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    print(name, '退出码', result.returncode, flush=True)
    return name, result.returncode


with tempfile.TemporaryDirectory(prefix='watch-legacy-') as tmp:
    stage = Path(tmp)
    for name in ['core','clients','packs','apps','config','node_modules','package.json']:
        (stage/name).symlink_to(root/name)
    shutil.copytree('scripts',stage/'scripts')
    insert(stage,'scripts/session-model/demo-driver.mjs','    return await execute({ command, api, rows, root,',"""
    const stream = 'ref:slack/TDEMO/conversation/CLAUNCH'
    await api('ambient/policies','PATCH',{stream,groupPolicy:'every_message'})
    assert.equal(rows('SELECT group_policy AS active FROM ambient_policies WHERE stream=?',stream)[0].active,'every_message')
    console.log('已在临时环境指定关注群',stream)
""")
    insert(stage,'scripts/connect-reading/check-window-references.mjs',"    worker.registered(name, owner, stream, 'g1')", """
    const { AmbientEngagement } = await import('../../core/proactivity/ambient-engagement.ts')
    new AmbientEngagement(store.rawDb).setGroupPolicy(scope.owner,stream,{groupPolicy:'every_message'})
    assert.equal(store.rawDb.prepare('SELECT group_policy AS active FROM ambient_policies WHERE owner=? AND stream=?').get(scope.owner,stream).active,'every_message')
    console.log('已在临时环境指定关注群',stream)
""")
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(run,selected))
    with (out/'results.tsv').open('x') as f:
        print('name','exit','log',file=f,sep='\t')
        for name,code in results:
            print(name,code,name+'.log',file=f,sep='\t')
            assert (out/(name+'.log')).read_text().rstrip().endswith('退出码 '+str(code))
    print('明确关注的旧场景通过',sum(code==0 for _,code in results),'总数',len(selected))
    sys.exit(int(any(code for _,code in results)))
