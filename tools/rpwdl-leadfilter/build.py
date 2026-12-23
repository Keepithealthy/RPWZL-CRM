#!/usr/bin/env python3
"""Builds the offline RPWDL lead filter into one HTML file (standard library only).

Usage: python3 build.py [output.html]      default output: dist/rpwdl-leadfilter.html (git-ignored)

src/index.html is the page skeleton. {{name}} is replaced by src/name: JSON files are minified, other files are
inserted as they are, without their final newline.
"""
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def read(name: str) -> str:
    return (ROOT / "src" / name).read_bytes().decode("utf-8")


def part(match: re.Match) -> str:
    name, text = match.group(1), read(match.group(1))
    if name.endswith(".json"):
        return json.dumps(json.loads(text), ensure_ascii=False, separators=(",", ":"))
    return text.removesuffix("\n")


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "dist" / "rpwdl-leadfilter.html"
    html = re.sub(r"\{\{([\w.-]+)\}\}", part, read("index.html")).encode("utf-8")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(html)
    print(f"{out}  {len(html)} bytes  sha256 {hashlib.sha256(html).hexdigest()}")


if __name__ == "__main__":
    main()
