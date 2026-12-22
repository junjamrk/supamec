"""核对五次交替运行记录。每次以新进程跑 G7.mjs 中的 slow 用例。"""
import re
import statistics
import sys
from pathlib import Path


def read(folder, side, index):
    output = (folder / f"{side}-{index}.log").read_text()
    elapsed = int(re.search(r"slow 前台毫秒 (\d+)", output)[1])
    assert elapsed < 900
    later = output.split('超出前台时限后 {', 1)[1].split('} 已唤醒', 1)[0]
    if side == 'old':
        assert 'completed: false' in later and 'cancelled: true' in later
        assert '慢源超时已收敛' in output and '退出码 1' in output
    else:
        assert 'completed: true' in later and 'cancelled: false' in later
        assert "补充 [ '补充结论，发布改在周五。' ]" in output and '退出码 0' in output
    return elapsed


directory = Path(sys.argv[1])
old = [read(directory, 'old', i) for i in range(1, 6)]
new = [read(directory, 'new', i) for i in range(1, 6)]
for name, sample in [('原版', old), ('现版', new)]:
    print(name, sample, '中位毫秒', statistics.median(sample), '极差', max(sample)-min(sample))
print('每组相差毫秒', [b-a for a, b in zip(old, new)])
print('由提问计至前台返回，含回环 HTTP、库写入与调度。900 毫秒截止，慢助手 1250 毫秒。')
print('原版五次取消，现版五次继续且仅补答一次。样本很小，不能外推真实模型的延迟。')
