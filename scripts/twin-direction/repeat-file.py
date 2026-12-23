"""G20 某个完整测试文件的独立复查。输出与阶段原表分开放。"""
from pathlib import Path
from tempfile import mkdtemp
import os
import runpy
import sys

assert os.environ['MEC_NETWORK_DISABLED']=='1'
source=Path(sys.argv[1])
assert source in Path('core/test').rglob('*.test.ts')
assert source.name not in ['engine-watch.test.ts','p3-gitea-review.test.ts']
out=Path(mkdtemp(dir=sys.argv[2],prefix=source.stem+'-'))
run_file=runpy.run_path('scripts/gap-fixes/G20.py')['run_file']
success=True
for trial in range(1,4):
    log=out/(str(trial)+'.log')
    result=run_file(source,log,None,None)
    print(log,'退出、总计、通过、失败、取消、跳过、待办',result,flush=True)
    if not (result[1] and result[0]==0 and result[1]==result[2] and result[3:]==[0,0,0,0]):
        success=False
sys.exit(int(not success))
