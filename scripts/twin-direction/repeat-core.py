"""同一份冻结源码与已构建的 G20 画廊，独立重跑完整核心测试，原结果保留。"""
from pathlib import Path
import hashlib
import runpy
import sys
import tempfile

source, app, evidence = map(Path,sys.argv[1:])
assert source.name.startswith('step') and app.name=='SupaMecMac'
assert app.is_file() and app.resolve().is_relative_to(Path('/private/tmp'))
assert (evidence/'core/results.tsv').is_file()
assert (evidence/'gallery.log').read_text().rstrip().endswith('退出码 0')
count=0
for row in (source/'源文件.tsv').read_text().splitlines():
    sha, name=row.split('\t')
    if name.startswith(('core/','packs/','clients/','scripts/gap-fixes/')) or name=='scripts/twin-direction/phase.py':
        assert hashlib.sha256(Path(name).read_bytes()).hexdigest()==sha, name
        count+=1
assert count>0
print('与本次冻结清单逐字节核对的文件数',count,'画廊构建',app,hashlib.sha256(app.read_bytes()).hexdigest(),flush=True)
engine=runpy.run_path('scripts/twin-direction/phase.py')['core']
out=Path(tempfile.mkdtemp(dir=evidence,prefix='核心复跑-'))
engine.__globals__.update(out=out,gallery=app)
print('重跑目录',out,flush=True)
with (out/'core.log').open('x') as log:
    result=engine(log)
print((out/'core.log').read_text())
sys.exit(result)
