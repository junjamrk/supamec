"""按 G20 和 repeat.md 复跑阶段验收。只在临时副本里增加退出码记录和临时目录隔离。"""
import csv
import fcntl
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile

test = Path("core/test")
replay = Path(".audit/connect-reading/replay")
session = Path(".audit/session-model")
gitea = Path(shutil.which("gitea") or "/tmp/supamec-stage6.cJRkI52f/forge/bin/gitea")
run_file = runpy.run_path("scripts/gap-fixes/G20.py")["run_file"]
first = [test / f"{name}.test.ts" for name in ("outbound-gate", "m6-budget-elevation-regressions")]
native = test / "engine-watch.test.ts"
forge = test / "p3-gitea-review.test.ts"
files = sorted(test.rglob("*.test.ts"), key=lambda p: (len(p.parts), p))
independent = [f for f in files if f not in first + [native, forge]]
assert sorted(first + independent + [native, forge]) == sorted(files)
assert os.environ["MEC_NETWORK_DISABLED"] == "1" and Path.home().resolve().is_relative_to(Path("/private/tmp"))


def utc():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_run(name, fn):
    log = out / f"{name}.log"
    with log.open("x") as target:
        print(utc(), "开始", name, file=target, flush=True)
        try:
            code = fn(target)
        except Exception:
            import traceback
            traceback.print_exc(file=target)
            code = 1
        print(utc(), "退出码", code, file=target)
    print(utc(), name, "退出码", code, flush=True)
    return code


def command(name, *args):
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="twin-check.") as tmp:
        return write_run(name, lambda log: subprocess.call(["bash", replay / "isolate", *args],
                         env=dict(os.environ, T=tmp), stdout=log, stderr=subprocess.STDOUT))


def core(log):
    root = out.resolve() / "core"
    root.mkdir()
    results = {}

    def check(path):
        dest = (root / path.relative_to(test)).with_suffix(".log")
        dest.parent.mkdir(exist_ok=True, parents=True)
        try:
            return run_file(path, dest, gallery, gitea)
        except Exception:
            import traceback
            with dest.open("a") as f:
                traceback.print_exc(file=f)
            return [1] + [None] * 6

    def record(path, row):
        results[path] = row
        print(path, *row, sep="\t", file=table, flush=True)
        if row[0] or not row[1] or row[2] != row[1] or None in row or any(row[3:]):
            print(path, *row, file=log, flush=True)

    with (root / "results.tsv").open("x") as table, ThreadPoolExecutor(max_workers=4) as pool:
        print("文件\t退出码\t总计\t通过\t失败\t取消\t跳过\t待办", file=table)
        for paths in [first, independent]:
            futures = {pool.submit(check, f): f for f in paths}
            for future in as_completed(futures):
                record(futures[future], future.result())
        for path in [forge, native]:
            record(path, check(path))
    assert set(results) == set(files)
    for title, group in [("顶层", [v for k, v in results.items() if k.parent == test]),
                         ("子目录", [v for k, v in results.items() if k.parent != test]),
                         ("全部", list(results.values()))]:
        print(title, len(group), "文件，非零", sum(row[0] != 0 for row in group), "缺统计", sum(None in row for row in group),
              "总计、通过、失败、取消、跳过、待办", *(sum(n or 0 for n in column) for column in list(zip(*group))[1:]), file=log)
    return int(any(r[0] or None in r or not r[1] or r[1] != r[2] or any(r[3:]) for r in results.values()))


def drivers(tmp):
    # 原脚本的 set -e 会让一项旧断言失败后同组剩余测试不运行。只包裹各个完整命令。
    def change(source, old, new):
        assert source.count(old) == 1, old
        return source.replace(old, new)
    repeat = (replay / "repeat.sh").read_text()
    repeat = change(repeat, "T=$(mktemp -d /tmp/reading.XXXXXXXX)", 'T="$PHASE_TMP"')
    repeat = change(repeat, 'cp "$B"/{isolate,manifest.py,regress} "$T/tools/"',
                    'cp "$B"/{isolate,manifest.py} "$T/tools/"\ncp "$T/regress" "$T/tools/"')
    repeat = change(repeat, 'bash "$B/units.sh"', 'bash "$T/units.sh"')
    repeat = change(repeat, 'isolated_check() {', '''failed=0
record_test() {
  local code=0
  "$@" || code=$?
  printf '%s\\t' "$code" >> "$PHASE_TABLE"
  printf '%q ' "$@" >> "$PHASE_TABLE"
  echo >> "$PHASE_TABLE"
  if [ "$code" != 0 ]; then failed=1; fi
}
isolated_check() {''')
    repeat = change(repeat, '  bash "$T/tools/isolate" "$@"', '  record_test bash "$T/tools/isolate" "$@"')
    repeat = change(repeat, '    bash "$T/tools/regress"', '    record_test bash "$T/tools/regress"')
    repeat += '\nexit "$failed"\n'
    units = change((replay / "units.sh").read_text(), "/tmp/reading-units.XXXXXXXX", '"$T"/reading-units.XXXXXXXX')
    # Q87 要求提供方走本地程序。仅有提供方替身的旧脚本在各自临时目录装入回环 Pi。
    units = change(units, "MEC_NETWORK_DISABLED=1 GIT_CONFIG_GLOBAL=",
                   "MEC_NETWORK_DISABLED=1 MEC_TEST_LOOPBACK_PI=1 GIT_CONFIG_GLOBAL=")
    # 四份账本的原检查会验证 /private/tmp/codex2.<标识>/h.<标识>，不能再套一层目录。
    regress = change((replay / "regress").read_text(), "tmp=$(mktemp -d /tmp/codex2.XXXXXXXX)", 'tmp="$PHASE_REGRESSION"')
    for file, text in [("repeat.sh", repeat), ("units.sh", units), ("regress", regress)]:
        (tmp / file).write_text(text)
        subprocess.run(["bash", "-n", tmp / file], check=True)


def run_old(name, log):
    tmp = Path(tempfile.mkdtemp(prefix="reading.", dir="/tmp"))
    regression = Path(tempfile.mkdtemp(prefix="codex2.", dir="/tmp")) if name == "regression" else None
    try:
        drivers(tmp)
        table = out / f"{name}.tsv"
        env = dict(os.environ, PHASE_TMP=str(tmp), PHASE_TABLE=str(table.resolve()))
        # macOS 的 /usr/bin/python3 会为子进程写入默认 SDKROOT，让 select-sdk.sh 跳过探测。
        env.pop("SDKROOT", None)
        if regression:
            env["PHASE_REGRESSION"] = str(regression)
        code = subprocess.call(["bash", tmp / "repeat.sh", name], env=env, stdout=log, stderr=subprocess.STDOUT)
        if name == "units":
            shutil.copytree(tmp / "units", out / "units")
            with (out / "units/results.tsv").open() as f:
                entries = list(csv.DictReader(f, delimiter="\t"))
            assert len(entries) == 60 and all(row["exit"] == "0" for row in entries), "阅读验收未全部通过"
        else:
            if name == "regression":
                src = replay.parent / "regression" / tmp.name
                tag = (src / "tag").read_text().strip()
                paths = [src, session / f"codex2-{tag}.tsv", session / f"codex2-{tag}-verify/result.tsv",
                         session / f"codex2-mac-{tag}/result.tsv"]
                if paths[1].is_file():
                    with (out / "逐项复查.log").open("x") as proof:
                        extra = subprocess.call(["python3","scripts/twin-direction/journey-evidence.py",str(regression),tag],
                                                env=env,stdout=proof,stderr=subprocess.STDOUT)
                        print("退出码",extra,file=proof)
                        code = code or extra
                (out / "回归路径.txt").write_text("".join(str(p) + "\n" for p in paths))
                for p in paths[1:]:
                    if p.is_file():
                        shutil.copy2(p, out / (p.name if p.suffix == ".tsv" and p.name != "result.tsv" else p.parent.name + ".tsv"))
            else:
                for image in tmp.rglob("*.png"):
                    dest = out / f"{name}-screens" / image.relative_to(tmp)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(image, dest)
            entries = table.read_text().splitlines()
            assert len(entries) == {"regression": 5, "web": 7, "mac": 4}[name]
            assert all(row.startswith("0\t") for row in entries), "有原验收命令失败"
        return code
    finally:
        # 留下原生二进制和工具，便于同一构建补跑。只回收本轮脚本自己的临时 HOME。
        if regression:
            for home in [*regression.glob("h.*"), *tmp.glob("isolation.*")]:
                if home.is_dir() and not home.is_symlink():
                    shutil.rmtree(home)
        else:
            shutil.rmtree(tmp)


@contextmanager
def native_window():
    with Path(".audit/twin-direction/原生窗口.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def old(name):
    if name in {"mac", "regression"}:
        with native_window():
            return write_run(name, lambda log: run_old(name, log))
    return write_run(name, lambda log: run_old(name, log))


if __name__ == "__main__":
    if sys.argv[1] == "--plan":
        with tempfile.TemporaryDirectory() as tmp:
            drivers(Path(tmp))
        print("优先", *first)
        print("分文件并行", len(independent), "单独运行", forge, native, "合计", len(files))
        print("其余分组：G20-runtime、G20-acp、units、web。原生回执结束后依次执行 regression、mac。")
        assert gitea.is_file() and os.access(gitea, os.X_OK)
        assert (replay / "isolate").is_file()
        sys.exit()
    assert sys.argv[1] in ["1", "2", "3", "4"]
    out = Path(".audit/twin-direction/step" + sys.argv[1])
    if out.exists():
        out = out / ("复跑-" + datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S"))
    out.mkdir(parents=True)
    print("阶段证据", out, flush=True)
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="twin-gallery.") as tmp, ThreadPoolExecutor(max_workers=5) as jobs:
        app = Path(tmp) / "gallery"
        gallery = app / "SupaMec.app/Contents/MacOS/SupaMecMac"
        results = {}
        tasks = {name: jobs.submit(command, name, "node", f"scripts/gap-fixes/{name}.mjs") for name in ["G20-runtime", "G20-acp"]}
        results["gallery"] = command("gallery", "bash", "scripts/gap-fixes/G20-gallery.sh", app)
        tasks.update({name: jobs.submit(old, name) for name in ["web", "units"]})
        results["core"] = write_run("core", core)
        results["regression"] = old("regression")
        results["mac"] = old("mac")
        results.update({name: future.result() for name, future in tasks.items()})
    with (out / "results.tsv").open("x") as f:
        print("分组\t退出码\t原始记录", file=f)
        for name, code in results.items():
            print(name, code, f"{name}.log", sep="\t", file=f)
    print("结果", out / "results.tsv", results)
    sys.exit(int(any(results.values())))
