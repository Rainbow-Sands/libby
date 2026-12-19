# Places each transcript line on the soak script: the line of the same
# speaker whose [start-1, end+1] holds the line's offset from the session
# start; of neighbouring lines, the latest that had started by then.
import json, sys
from datetime import datetime
lines_file, base_iso, limit = sys.argv[1], sys.argv[2], float(sys.argv[3])
names = {"Mira": "dm", "Pip": "pip", "Lyra": "lyra", "Brannoc": "brannoc", "Thorin": "thorin"}
script = [m for m in json.load(open("/home/daniel/libby-soak/manifest.json")) if m["start"] < limit]
lines = json.load(open(lines_file))["lines"]
iso = lambda s: datetime.fromisoformat(s.replace("Z", "+00:00"))
base = iso(base_iso)
placed, unmatched = [], []
for line in lines:
    offset = (iso(line["timestamp"]) - base).total_seconds()
    who = names.get(line["speaker"], line["speaker"])
    hits = [m for m in script if m["who"] == who and m["start"] - 1 <= offset <= m["end"] + 1]
    if hits:
        # Of neighbouring lines, the latest that had started by then.
        started = [m for m in hits if m["start"] <= offset + 0.5]
        best = max(started, key=lambda m: m["start"]) if started else hits[0]
        placed.append((offset, best["i"], who, line["text"]))
    else:
        unmatched.append((round(offset, 1), who, line["text"]))
order = [i for _, i, _, _ in placed]
backwards = [(a, b) for a, b in zip(order, order[1:]) if b < a]
missing = sorted({m["i"] for m in script} - set(order))
print(f"transcript lines: {len(lines)}; script lines in the first {limit:.0f} s: {len(script)}")
print(f"placed on a script line: {len(placed)}; out of order pairs: {len(backwards)} {backwards}")
print(f"script lines with no transcript line: {missing}")
print(f"unmatched transcript lines: {unmatched}")
print()
for offset, i, who, text in placed:
    print(f"{offset:7.1f}s  #{i:<3} {who:8} {text[:70]}")
