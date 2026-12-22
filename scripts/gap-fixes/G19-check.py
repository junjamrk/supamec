"""从两版实际回环请求、收据和节点复核逐轮计量，费用只算前 20 轮。"""
from hashlib import sha256
import json
from pathlib import Path
import sys

def same(left, right):
    count = 0
    for x, y in zip(left, right):
        if x != y:
            break
        count += 1
    return count

def read_rows(directory):
    return [json.loads(line) for line in directory.read_text().splitlines()]

def verify(path, current):
    rows = read_rows(path / '轮次.jsonl')
    assert [r['n'] for r in rows] == list(range(1, len(rows) + 1)) and len(rows) >= 20
    previous = []
    primary = (path / '前20轮.jsonl').read_bytes().splitlines()
    assert len(primary) == 20
    for row, raw in zip(rows[:20], primary):
        assert row['hash'] == sha256(raw).hexdigest()
        body = json.loads(raw)
        messages = body['messages']
        assert body['stream'] and len(messages) == 2 * row['n']
        assert messages[-1]['role'] == 'user' and messages[-1]['content'].endswith(row['question'])
        assert row['time'] in messages[-1 if current else 0]['content']
        assert '潮汐样本' in messages[-1 if current else 0]['content']
        assert all('潮汐样本' not in m['content'] for m in (messages[:1] if current else messages[1:]))
        parts = [body['tools'], *messages]
        assert len(row['parts']) == len(parts)
        assert all(isinstance(u, int) and u > 0 for u in row['parts'])
        assert row['input'] == sum(row['parts'])
        shared = same(previous, parts)
        assert row['cached'] == sum(row['parts'][:shared])
        if previous:
            assert shared == (len(previous) if current else 1)
        previous = parts
    nodes = [r for r in rows if r['summary']]
    assert nodes, '未见实际摘要调用'
    first = nodes[0]['n']
    assert first > 20 and [r['n'] for r in nodes] == [first]
    assert all(r['water'] < 89600 for r in rows[:first-1])
    assert rows[first-1]['water'] >= 89600
    assert len(rows) == first + 1
    ends = read_rows(path / '水位前后.jsonl')
    assert len(ends) == 3 and nodes[0]['node'] in str(ends[-1]['messages'])
    assert not any('LCM Summary node=' in str(b['messages']) for b in ends[:2])
    for row in rows:
        assert row['hits'] and row['usage'] == [row['input'], row['cached'], row['output']]
        assert row['input'] >= row['cached'] >= 0
        assert row['outcome'] == 'completed' and row['calls'] == 1
        assert abs(row['price'] - (row['input'] - 0.9 * row['cached']) / 1e6) < 1e-12
        assert abs(row['full'] - row['input'] / 1e6) < 1e-12
    result = {k: round(sum(r[k] for r in rows[:20]), 9) for k in
              ['input', 'cached', 'price', 'full', 'wire', 'wireCached', 'estimate', 'retained', 'output']}
    result['first'] = first
    print(path.name, '检索命中轮数', len(rows), '首次压缩', first, '下一轮读到摘要', first + 1,
          '前 20 轮', json.dumps(result, ensure_ascii=False))
    return rows, result

def check_pair(root):
    labels = ['41efadb', '现版']
    missing = [tag for tag in labels if not (root / tag / '轮次.jsonl').is_file()]
    assert not missing, '缺少两版的 20 轮原始请求、逐轮计量和首次压缩证据。缺 ' + '、'.join(missing)
    left, a = verify(root / labels[0], False)
    right, b = verify(root / labels[1], True)
    for x, y in zip(left, right):
        for key in ['n', 'question', 'reply', 'time', 'hits', 'retrieved', 'output']:
            assert x[key] == y[key], (key, x['n'], x[key], y[key])
    print('通过。两版共同轮次的问题、时钟、检索、回答及输出 token 一致，水位前后和两档费用已核对。')
    return a, b

if __name__ == '__main__':
    check_pair(Path(sys.argv[1]))
