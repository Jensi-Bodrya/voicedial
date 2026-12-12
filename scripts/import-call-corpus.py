#!/usr/bin/env python3
"""Import consented 8 kHz call corpus metadata (no raw PII in git)."""
import json
import sys
from pathlib import Path


def main(path: str) -> None:
    data = json.loads(Path(path).read_text())
    print(f"corpus items={len(data)} languages={sorted({i.get('language') for i in data})}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).with_name("corpus-empty.json")))
