#!/usr/bin/env python3
"""Bounded, local-only PRD text/ZIP reader; never extracts or executes members."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath, PureWindowsPath
import stat
import sys
import zipfile
import zlib

MAX_SOURCE = 128 * 1024 * 1024
MAX_TOTAL = 256 * 1024 * 1024
MAX_MEMBER = 16 * 1024 * 1024
MAX_ENTRIES = 10000


def source(path):
    p = Path(path)
    if not p.is_absolute() or p.is_symlink() or not p.is_file():
        raise ValueError("file must be an absolute regular file, not a symlink")
    if p.stat().st_size > MAX_SOURCE:
        raise ValueError("source exceeds 128 MiB budget")
    return p


def entries(archive):
    infos = archive.infolist()
    if len(infos) > MAX_ENTRIES or sum(i.file_size for i in infos) > MAX_TOTAL:
        raise ValueError("ZIP directory or expanded-size budget exceeded")
    result, seen = [], set()
    for info in infos:
        name = info.filename
        path = PurePosixPath(name)
        mode = info.external_attr >> 16
        if (not name or "\\" in name or ":" in name or "\x00" in name
                or path.is_absolute() or PureWindowsPath(name).is_absolute()
                or ".." in path.parts or info.flag_bits & 1):
            raise ValueError("unsafe or encrypted ZIP member: " + name)
        kind = stat.S_IFMT(mode)
        if kind not in (0, stat.S_IFREG, stat.S_IFDIR):
            raise ValueError("ZIP links/special files are not supported: " + name)
        normalized = str(path)
        if normalized in seen:
            raise ValueError("duplicate ZIP member: " + name)
        seen.add(normalized)
        if not info.is_dir():
            result.append(info)
    return result


def inspect(path, action, member, offset, limit):
    p = source(path)
    # One in-memory byte snapshot keeps the digest and subsequent reads consistent.
    data = p.read_bytes()
    if len(data) > MAX_SOURCE:
        raise ValueError("source exceeds 128 MiB budget")
    digest = hashlib.sha256(data).hexdigest()
    from io import BytesIO
    is_zip = p.suffix.lower() == ".zip"
    archive = zipfile.ZipFile(BytesIO(data)) if is_zip else None
    try:
        infos = entries(archive) if archive else None
        if action == "inventory":
            items = ([{"file": i.filename, "bytes": i.file_size} for i in infos]
                     if archive else [{"file": "@body", "bytes": len(data)}])
            if offset > len(items):
                raise ValueError("inventory offset exceeds directory length")
            end = min(offset + limit, len(items))
            return {"outcome": "read", "sourceDigest": digest, "entries": items[offset:end],
                    "total": len(items), "nextOffset": end, "hasMore": end < len(items)}
        if archive:
            if member is None:
                raise ValueError("ZIP reads require one exact --member")
            matches = [i for i in infos if i.filename == member]
            if len(matches) != 1:
                raise ValueError("ZIP member not found: " + member)
            if matches[0].file_size > MAX_MEMBER:
                raise ValueError("member exceeds 16 MiB text-read budget")
            with archive.open(matches[0]) as stream:
                body = stream.read(MAX_MEMBER + 1)
        else:
            if member not in (None, "@body"):
                raise ValueError("ordinary files only support @body")
            body = data
        if len(body) > MAX_MEMBER:
            raise ValueError("body exceeds 16 MiB text-read budget")
        if b"\x00" in body:
            raise ValueError("binary content requires an appropriate read-only tool")
        text = body.decode("utf-8-sig", errors="strict")
        if offset > len(text):
            raise ValueError("read offset exceeds text length")
        end = min(offset + limit, len(text))
        return {"outcome": "read", "sourceDigest": digest, "file": member or "@body",
                "offset": offset, "text": text[offset:end], "total": len(text),
                "nextOffset": end, "hasMore": end < len(text)}
    finally:
        if archive:
            archive.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("inventory", "read"))
    parser.add_argument("--file", required=True)
    parser.add_argument("--member")
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    limit = args.limit if args.limit is not None else (50 if args.action == "inventory" else 12000)
    maximum = 100 if args.action == "inventory" else 12000
    try:
        if args.offset < 0 or limit < 1 or limit > maximum:
            raise ValueError("invalid offset/limit for " + args.action)
        result = inspect(args.file, args.action, args.member, args.offset, limit)
    except (ValueError, OSError, UnicodeError, zipfile.BadZipFile, zlib.error, RuntimeError, NotImplementedError) as error:
        print(json.dumps({"outcome": "blocked", "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
