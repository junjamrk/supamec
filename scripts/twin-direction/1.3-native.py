"""另编一个 Q83 探针，旧用例在每个阶段原样执行。用同一原生窗口、同一回环来源和真实按钮。"""
import fcntl, os, subprocess, tempfile
from pathlib import Path
assert os.environ["MEC_NETWORK_DISABLED"] == "1" and str(Path.home().resolve()).startswith("/private/tmp/")
# 由 Python 启动的 shell 会拿到系统默认 SDKROOT。重新交给仓库脚本挑选。
os.environ.pop("SDKROOT",None)
base = Path("scripts/session-model/NativeSessionCheck.swift").read_text()
signature = "  func undo(_ id: String) async throws {"
start = base.index(signature)
part = base[start:base.index('    guard let shown = visibility.undoArea(for: card)',start)]
part = part.replace(signature, "  func realUndo(_ id: String) async throws {")
part += r"""
    guard let current = visibility.undoPreview?.displayed, let now = current.undo else { throw CoreError.badResponse }
    print("初次与当前预览的剩余毫秒", previous.remainingMs, now.remainingMs,
          "旧快照仍匹配", visibility.undoArea(for: card) != nil, "新快照匹配", visibility.undoArea(for: current) != nil)
    try check(card.id == current.id && card.messageId == current.messageId && card.text == current.text,
              "窗口切换时卡片身份改变")
    try check(visibility.undoArea(for: current) != nil && !visibility.undoVisible(for: current),
              "完整预览在后台没有正确显示")
    let after = try await client.send(CoreAPI.getSession(sessionId: id)).delivery
    guard let timer = after?.undo else { throw CoreError.badResponse }
    print("后台回读剩余毫秒", timer.remainingMs, "可见毫秒", timer.visibleMs)
    try check(after?.id == card.id && timer.remainingMs < previous.remainingMs && timer.visibleMs == previous.visibleMs,
              "应在后台继续倒计时，不虚增可见时间")
    try await exchange("hidden")
    let control = try await undoControl()
    control.performClick(nil)
    try await wait(1.2)
    try capture("undone")
    let entries = try await client.send(CoreAPI.listDeliveries(sessionId: id)).items
    try check(entries.contains(where: { $0.id == card.id && $0.state == .denied }), "原生按钮未取消")
    let updated = try await client.send(CoreAPI.getSession(sessionId: id))
    try check(updated.delivery == nil, "撤回后仍有待发")
    print("通过。后台继续计时，原生按钮已使投递进入拒绝状态，待发清空。")
  }

"""
check = base.replace(signature, part + signature).replace('try await undo(dm.id)', 'try await realUndo(dm.id)')
assert base[start:base.index('  func typeText',start)] in check
scratch = Path(tempfile.mkdtemp(prefix='test-undo-'))
(scratch/'Check.swift').write_text(check)
build = Path('scripts/session-model/check-mac.sh').read_text()
build = build[build.index('cd "$mac"'):build.index('cd "$root"')]
build = build.replace('"$root/scripts/session-model/NativeSessionCheck.swift"', '"$scratch/Check.swift"')
subprocess.run(['bash','-c','set -euo pipefail\nroot=$PWD\nmac="$root/clients/supamec-mac"\nscratch=$1\nscenario=undo\n'+build,
                '_',str(scratch)],check=True)
out=Path('.audit/twin-direction/1.3/原生')
with Path(".audit/twin-direction/原生窗口.lock").open("a") as lock:
    print('等待独占回环测试窗口',flush=True)
    fcntl.flock(lock,fcntl.LOCK_EX)
    print('开始原生探针',flush=True)
    codes=[]
    for language in ['zh','en']:
        images=tempfile.mkdtemp(prefix=language+'-',dir=out)
        codes.append(subprocess.call(['node','scripts/session-model/verify-native.mjs',str(scratch/'check'),images,'undo',language]))
    print('中英文退出码',codes)
    assert codes == [0,0]
