#!/usr/bin/env python3
"""Compile catalog-705.json from catalog-705.md and validate the uistacks-supamec-ui skill."""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKILL_MD = ROOT / "SKILL.md"
CATALOG_MD = ROOT / "references" / "catalog-705.md"
CATALOG_JSON = ROOT / "references" / "catalog-705.json"
MAPPING_MD = ROOT / "references" / "supamec-interaction-mapping.md"
CLI_MJS = ROOT / "scripts" / "uistacks-catalog.mjs"


def main() -> int:
    skill_text = SKILL_MD.read_text(encoding="utf-8")
    if not skill_text.startswith("---\n") or "name: uistacks-supamec-ui" not in skill_text or "description:" not in skill_text:
        print("FAIL: SKILL.md frontmatter missing name or description", file=sys.stderr)
        return 1

    for match in re.finditer(r"\[[^\]]+\]\((\./[^)]+)\)", skill_text):
        rel = match.group(1).split("#")[0]
        target = (ROOT / rel).resolve()
        if not target.exists():
            print(f"FAIL: broken link in SKILL.md -> {rel}", file=sys.stderr)
            return 1

    categories = []
    current = None
    for raw in CATALOG_MD.read_text(encoding="utf-8").splitlines():
        h = re.match(r"^###\s+\d+\.\s+(.+?)\s+\((\d+)\)\s*$", raw)
        if h:
            current = {"name": h.group(1), "expected": int(h.group(2)), "items": []}
            categories.append(current)
            continue
        item = re.match(r"^-\s+`([a-z0-9-]+)`\s+—\s+(.+?)(\s+\[Free\])?\s*$", raw)
        if item and current is not None:
            current["items"].append({
                "slug": item.group(1),
                "title": item.group(2).strip(),
                "free": bool(item.group(3)),
            })

    if len(categories) != 23:
        print(f"FAIL: expected 23 categories, got {len(categories)}", file=sys.stderr)
        return 1

    slugs = set()
    total = 0
    free_total = 0
    out_categories = []
    for cat in categories:
        actual = len(cat["items"])
        if actual != cat["expected"]:
            print(f"FAIL: category {cat['name']} expected {cat['expected']}, got {actual}", file=sys.stderr)
            return 1
        for it in cat["items"]:
            if it["slug"] in slugs:
                print(f"FAIL: duplicate slug {it['slug']}", file=sys.stderr)
                return 1
            slugs.add(it["slug"])
            total += 1
            if it["free"]:
                free_total += 1
        out_categories.append({"name": cat["name"], "count": actual, "items": cat["items"]})

    if total != 705 or free_total != 73:
        print(f"FAIL: expected 705 total / 73 free, got {total} total / {free_total} free", file=sys.stderr)
        return 1

    payload = {
        "source": "https://uistacks.dev/components",
        "verifiedAt": "2026-12-26",
        "totalCategories": len(out_categories),
        "totalComponents": total,
        "freeComponents": free_total,
        "categories": out_categories,
    }
    CATALOG_JSON.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    # Verify every slug in uistacks-catalog.mjs SURFACE_MAP exists in catalog
    cli_text = CLI_MJS.read_text(encoding="utf-8")
    surface_block = cli_text.split("const SURFACE_MAP = {")[1].split("}")[0]
    for s in re.findall(r"'([a-z0-9-]+)'", surface_block):
        if s not in slugs:
            print(f"FAIL: SURFACE_MAP slug '{s}' not in 705 catalog", file=sys.stderr)
            return 1

    # Verify every slug in table columns 2 & 3 of supamec-interaction-mapping.md
    for line in MAPPING_MD.read_text(encoding="utf-8").splitlines():
        if not line.startswith("| **"):
            continue
        cols = [c.strip() for c in line.split("|")]
        if len(cols) >= 5 and ("Surface" not in cols[1]) and ("Reference Product" not in cols[1]):
            for col in (cols[2], cols[3]):
                for s in re.findall(r"`([a-z0-9-]+)`", col):
                    if s not in slugs:
                        print(f"FAIL: mapping slug '{s}' not in 705 catalog", file=sys.stderr)
                        return 1

    print(json.dumps({
        "ok": True,
        "skill": "uistacks-supamec-ui",
        "categories": len(out_categories),
        "components": total,
        "free": free_total,
        "catalogJson": str(CATALOG_JSON.relative_to(ROOT)),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
