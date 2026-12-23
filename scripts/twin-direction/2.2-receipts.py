"""在旧界面验收的临时副本中明确指定关注群。原入口、截图与所有断言均保留。"""
import difflib
import fcntl
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

assert os.environ['MEC_NETWORK_DISABLED']=='1'
assert Path.home().resolve().is_relative_to(Path('/private/tmp'))
mode = sys.argv[1]
assert mode in ['web','mac','mac-origin']
root = Path.cwd()
base = root/'scripts/connect-reading'
evidence = root/'.audit/twin-direction/2.2/关注群复验'
evidence.mkdir(parents=True,exist_ok=True)
out = Path(tempfile.mkdtemp(dir=evidence,prefix='回执-'+mode+'-'))
print(out,flush=True)
with tempfile.TemporaryDirectory(prefix='watch-ui-') as tmp:
    stage = Path(tmp).resolve()
    subprocess.run([sys.executable,'-B','.audit/connect-reading/replay/remove.py',stage],check=True)
    if mode == 'mac-origin':
        driver = (base/'check-native.mjs').read_text()
        driver = re.sub(r"from '(\.[^']+)'",lambda m:"from '"+(base/m[1]).resolve().as_uri()+"'",driver)
        assert driver.count('resolve(import.meta.dirname,')==1
        driver = driver.replace('resolve(import.meta.dirname,','resolve('+repr(str(base))+',')
        (stage/'check-native.mjs').write_text(driver)
        for p in base.glob('Native*.swift'):
            shutil.copy2(p,stage/p.name)
    if mode == 'web':
        target = stage/'receipts-web.mjs'
        start = target.read_text()
        assert start.count("'.audit/connect-reading/") == 1
        start = start.replace("'.audit/connect-reading/","'"+str(out)+'/')
        marker = '    const { web, api, command, rows } = ctx'
        command = ['node',target,'--all']
    else:
        target = stage/'check-native.mjs'
        start = target.read_text()
        marker = '        const { root, stateDir, api, rows } = host'
        command = ['bash',stage/'run','connect-limits','zh']
    add = """
    const stream = 'ref:slack/TDEMO/conversation/CLAUNCH'
    await api('ambient/policies','PATCH',{stream,groupPolicy:'every_message'})
    assert.equal(rows('SELECT group_policy AS active FROM ambient_policies WHERE stream=?',stream)[0].active,'every_message')
    console.log('已在临时环境指定关注群',stream)
"""
    assert start.count(marker) == 1
    after = start.replace(marker,marker+add)
    target.write_text(after)
    (out/'仅增关注.patch').write_text(''.join(difflib.unified_diff(
        start.splitlines(True),after.splitlines(True),'a/'+target.name,'b/'+target.name)))
    env = dict(os.environ, CONNECT_VARIANT='all')
    env.pop('SDKROOT',None)
    if mode == 'web':
        status = subprocess.run(command,env=env).returncode
    else:
        with (root/'.audit/twin-direction/原生窗口.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            print('开始检查临时 Mac 窗口',flush=True)
            status = subprocess.run(command,env=env).returncode
    if mode != 'web':
        for p in Path(env['TMPDIR']).glob('session-mac.*/output/connect-limits'):
            shutil.copytree(p,out/'connect-limits')
    print('图片数',len(list(out.rglob('*.png'))))
    sys.exit(status)
