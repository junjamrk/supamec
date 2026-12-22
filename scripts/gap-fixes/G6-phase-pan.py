"""对照原生交互结果。原判定失败时只证明与起点相同，绝不将它写为通过。"""
from pathlib import Path
import sys

stage = Path(sys.argv[1])
baseline = Path('.audit/gap-fixes/G2/阶段0')
mac = Path((stage / '回归路径.txt').read_text().splitlines()[-1]).parent
for lang, old in [('zh', '基准画布'), ('en', '基准画布英文')]:
    results = []
    for label, path in [('41efadb', baseline / (old + '.log')), ('当前', mac / ('interactions-' + lang + '.txt'))]:
        lines = path.read_text(errors='replace').splitlines()
        checks = [s for s in lines if s.startswith(('FAIL ', 'Interaction checks:'))]
        print(label, lang, '、'.join(checks), path)
        assert checks == ['FAIL the clue canvas pans and zooms pan did not move',
                          'Interaction checks: 13 of 14 passed', 'FAIL Failed: the clue canvas pans and zooms']
        results.append(checks)
    assert results[0] == results[1]
print('两边失败完全相同，原生平移仍然未通过。')
