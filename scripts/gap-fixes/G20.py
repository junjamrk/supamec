"""从仓库根目录执行 python3 scripts/gap-fixes/G20.py 新证据目录。每个文件用独立的临时主目录。"""
import argparse
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


def run_file(source, log, gallery, gitea):
    with tempfile.TemporaryDirectory(prefix="supamec-G20-", dir="/tmp") as tmp:
        root = Path(tmp)
        for name in ("home", "tmp", "state", "bin"):
            (root / name).mkdir()
        for name in ("node", "npm"):
            (root / "bin" / name).symlink_to(shutil.which(name))
        env = dict(HOME=str(root / "home"), TMPDIR=str(root / "tmp"),
                   MEC_STATE_DIR=str(root / "state"), CODEX_HOME=str(root / "home/.codex"),
                   MEC_NETWORK_DISABLED="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
                   PATH=f"{root}/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                   LANG="en_US.UTF-8", LC_ALL="en_US.UTF-8", npm_config_offline="true")
        if gallery and source.name == "engine-watch.test.ts":
            env.update(MEC_RECEIPT_GALLERY=str(gallery), MEC_RECEIPT_PICTURES=str(log.parent))
        command = ["node", "--test", "--test-reporter=spec", str(source)]
        if gitea and source.name == "p3-gitea-review.test.ts":
            command = ["node", "scripts/gap-fixes/G20-forge.mjs", str(gitea)]
        with log.open("x") as output:
            print(*command, file=output, flush=True)
            code = subprocess.run(command, env=env, stdout=output, stderr=subprocess.STDOUT).returncode
            print("退出码", code, file=output)
        counts = dict(re.findall(r"^ℹ (\w+) (\d+)$", log.read_text(errors="replace"), re.M))
        return [code, *(int(counts[k]) if k in counts else None
                        for k in ("tests", "pass", "fail", "cancelled", "skipped", "todo"))]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--gallery", type=Path, help="原生回执测试程序")
    parser.add_argument("--gitea", type=Path, help="本机 Gitea 可执行文件，用于创建一次性回环仓库")
    args = parser.parse_args()
    root = Path("core/test")
    first = [root / f"{name}.test.ts" for name in ("outbound-gate", "m6-budget-elevation-regressions")]
    files = sorted(root.rglob("*.test.ts"), key=lambda f: (len(f.parts), f))
    assert files and set(first) <= set(files)
    args.out.mkdir(parents=True)
    results = []
    with (args.out / "results.tsv").open("x") as table:
        print("文件\t退出码\t总计\t通过\t失败\t取消\t跳过\t待办", file=table)
        for source in first + [f for f in files if f not in first]:
            log = (args.out / source.relative_to(root)).with_suffix(".log")
            log.parent.mkdir(parents=True, exist_ok=True)
            row = run_file(source, log, args.gallery.resolve() if args.gallery else None, args.gitea)
            print(source, *row, sep="\t", file=table, flush=True)
            results.append((source, row))
            if row[0] or any(row[4:]) or None in row:
                print(source, *row, flush=True)
    for title, group in (("顶层", [r for f, r in results if f.parent == root]),
                         ("子目录", [r for f, r in results if f.parent != root]),
                         ("全部", [r for _, r in results])):
        print(title, len(group), "文件，非零", sum(r[0] != 0 for r in group),
              "缺统计", sum(None in r for r in group), "总计、通过、失败、取消、跳过、待办",
              *(sum(n for n in col if n is not None) for col in list(zip(*group))[1:]))
    return int(any(r[0] or None in r or not r[1] or r[1] != r[2] for _, r in results))


if __name__ == "__main__":
    raise SystemExit(main())
