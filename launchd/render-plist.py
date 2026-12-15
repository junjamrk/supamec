#!/usr/bin/env python3
"""Render the local launch agent to stdout or --output. Never installs or loads it."""
import argparse
import os
from pathlib import Path
import plistlib
import re
import shutil
import sys
from xml.sax.saxutils import escape


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--state-dir", type=Path, default=Path(os.environ.get("MEC_STATE_DIR", "~/.mec")))
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.node is None:
        parser.error("node was not found on PATH; pass --node /path/to/node")
    root = args.repo_root.expanduser().resolve()
    node = Path(args.node).expanduser().absolute()
    entry = root / "core" / "main.ts"
    if not node.is_file() or not os.access(node, os.X_OK):
        parser.error(f"node is not executable: {node}")
    if not entry.is_file():
        parser.error(f"core entry point does not exist: {entry}")
    values = {
        "NODE_BIN": str(node),
        "REPO_ROOT": str(root),
        "MAIN_JS": str(entry),
        "STATE_DIR": str(args.state_dir.expanduser().resolve()),
        "PATH_ENV": os.pathsep.join(dict.fromkeys([str(node.parent), *os.get_exec_path()])),
    }
    template = Path(__file__).with_name("com.supamec.engine.plist.template").read_text()
    rendered = re.sub(r"\{\{([A-Z_]+)\}\}", lambda token: escape(values[token[1]]), template).encode()
    plistlib.loads(rendered)
    if args.output:
        args.output.write_bytes(rendered)
    else:
        sys.stdout.buffer.write(rendered)


if __name__ == "__main__":
    main()
