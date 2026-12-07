#!/usr/bin/env python3
"""WO-HF-03.2 FIX-01 — measures the empty (black) band on an exported photo.

The source stage paints anything that samples outside the photo transparent, and
a JPEG export writes that as pure black. With Constrain Crop ON there must be no
such band on any edge, so this script counts, for every export, the rows and
columns that are almost entirely black and reports the widest run on each side.

    python3 tools/qa/hf03-2-margin.py docs/uat/hf-03/assets/uat-real-03-2

Writes `margin-report.json` next to the case folders and prints a table.
"""
import json
import os
import sys

try:
    import numpy as np
    from PIL import Image
except ImportError as error:  # pragma: no cover - environment guard
    print(f"needs Pillow and numpy: {error}", file=sys.stderr)
    raise

# A pixel this dark counts as empty; JPEG noise around a transparent edge stays
# well below it, while photo shadows rarely reach it across a whole row.
DARK = 6
RUN_SHARE = 0.98


def runs(indices):
    out = []
    for value in indices:
        if out and value == out[-1][1] + 1:
            out[-1][1] = value
        else:
            out.append([value, value])
    return out


def measure(path):
    image = Image.open(path).convert("RGB")
    pixels = np.asarray(image).astype(int)
    height, width, _ = pixels.shape
    luminance = pixels.mean(axis=2)
    dark = luminance < DARK
    dark_rows = [y for y in range(height) if dark[y].mean() >= RUN_SHARE]
    dark_cols = [x for x in range(width) if dark[:, x].mean() >= RUN_SHARE]
    row_runs = runs(dark_rows)
    col_runs = runs(dark_cols)
    edges = {
        "top": 0,
        "bottom": 0,
        "left": 0,
        "right": 0,
    }
    for start, end in row_runs:
        if start == 0:
            edges["top"] = max(edges["top"], end + 1)
        if end == height - 1:
            edges["bottom"] = max(edges["bottom"], height - start)
    for start, end in col_runs:
        if start == 0:
            edges["left"] = max(edges["left"], end + 1)
        if end == width - 1:
            edges["right"] = max(edges["right"], width - start)
    return {
        "file": path,
        "size": [width, height],
        "darkShare": round(float(dark.mean()) * 100, 3),
        "emptyEdgePx": edges,
        "emptyEdgeShare": {
            side: round(value / (height if side in ("top", "bottom") else width) * 100, 3)
            for side, value in edges.items()
        },
        "worstEdgePx": max(edges.values()),
    }


def main(root):
    report = []
    for folder in sorted(os.listdir(root)):
        directory = os.path.join(root, folder)
        if not os.path.isdir(directory):
            continue
        for name in sorted(os.listdir(directory)):
            if name.startswith("04-export"):
                report.append({"case": folder, **measure(os.path.join(directory, name))})
    target = os.path.join(root, "margin-report.json")
    with open(target, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
    print(f"{'case':32} {'size':>12} {'top':>5} {'bottom':>7} {'left':>5} {'right':>6} {'worst':>6}")
    for entry in report:
        width, height = entry["size"]
        edges = entry["emptyEdgePx"]
        print(
            f"{entry['case']:32} {width}x{height:<6} {edges['top']:5} {edges['bottom']:7} "
            f"{edges['left']:5} {edges['right']:6} {entry['worstEdgePx']:6}"
        )
    print(f"\n-> {target}")
    return 0 if all(entry["worstEdgePx"] == 0 for entry in report) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "docs/uat/hf-03/assets/uat-real-03-2"))
