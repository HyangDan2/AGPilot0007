#!/usr/bin/env python3
"""P0.1 — matte path measurement (host CPU, onnxruntime 1.31.1 CPU EP).

Measures, for the two models the app chooses between:
  * session build time and peak RSS,
  * inference time on three real sample photos,
  * the peak of "reuse the session" vs "build a second session while the first
    is still alive" (the mobile crash hypothesis: the rebuild allocates the
    graph again while the old arena is still resident),
  * alpha quality proxies with the app's post-processing rules.

These are host CPU numbers, not iPhone numbers; the QA doc says so.

Usage: python3 tools/qa/p01-measure.py [--model ID] [--out PATH]
"""
from __future__ import annotations

import argparse
import gc
import json
import statistics
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
MODELS = {
    "u2netp-320-fp32-compat": (ROOT / "public/models/u2netp.onnx", 320, "probability"),
    "birefnet-lite-512-fp32-compat": (ROOT / "public/models/birefnet-lite-512-fp32.onnx", 512, "logits"),
}
SAMPLES = [
    ROOT / "public/samples/film_test_portrait.jpg",
    ROOT / "public/samples/landscape_test.png",
    ROOT / "public/samples/portrait_test.png",
]
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
WORK_EDGE = 1024  # mobile preview cap (deviceProfile MOBILE_PREVIEW_MAX_EDGE)


def status_mb(field: str) -> float:
    try:
        with open("/proc/self/status") as handle:
            for line in handle:
                if line.startswith(field):
                    return int(line.split()[1]) / 1024.0
    except OSError:
        pass
    return 0.0


def rss_mb() -> float:
    return status_mb("VmRSS:")


def hwm_mb() -> float:
    return status_mb("VmHWM:")


def reset_hwm() -> None:
    try:
        with open("/proc/self/clear_refs", "w") as handle:
            handle.write("5")
    except OSError:
        pass


def load_work(path: Path) -> np.ndarray:
    image = Image.open(path).convert("RGB")
    scale = WORK_EDGE / max(image.size)
    if scale < 1:
        image = image.resize(
            (max(1, round(image.width * scale)), max(1, round(image.height * scale))),
            Image.LANCZOS,
        )
    return np.asarray(image)


def squashed(rgb: np.ndarray, grid: int) -> np.ndarray:
    image = Image.fromarray(rgb).resize((grid, grid), Image.BILINEAR)
    return np.asarray(image, dtype=np.float32) / 255.0


def to_input(rgb: np.ndarray, grid: int) -> np.ndarray:
    x = (squashed(rgb, grid) - MEAN) / STD
    return np.transpose(x, (2, 0, 1))[None].astype(np.float32)


def sigmoid(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-x))


def box_blur(plane: np.ndarray, radius: int) -> np.ndarray:
    if radius <= 0:
        return plane
    pad = np.pad(plane, radius, mode="edge")
    kernel = radius * 2 + 1
    cum = np.cumsum(np.cumsum(pad, axis=0), axis=1)
    cum = np.pad(cum, ((1, 0), (1, 0)))
    return (
        cum[kernel:, kernel:] - cum[:-kernel, kernel:] - cum[kernel:, :-kernel] + cum[:-kernel, :-kernel]
    ) / (kernel * kernel)


def clean_alpha(alpha: np.ndarray, low_guide: np.ndarray) -> np.ndarray:
    """Veil/backdrop suppression in the spirit of `cleanMatteAlpha`."""
    blur = box_blur(alpha, 2)
    haze = np.clip((0.42 - blur) / 0.42, 0.0, 1.0)
    guide_luma = low_guide.mean(axis=2)
    flat = np.clip((0.22 - guide_luma) / 0.22, 0.0, 1.0)
    return np.clip(alpha * (1.0 - 0.55 * haze * flat), 0.0, 1.0)


def metrics(alpha: np.ndarray) -> dict:
    coverage = float((alpha > 127).mean() * 100.0)
    soft = float(((alpha > 17) & (alpha < 238)).mean() * 100.0)
    gy, gx = np.gradient(alpha.astype(np.float32))
    grad = np.hypot(gx, gy)
    band = (alpha > 102) & (alpha < 153) & (grad > 1e-4)
    transition = float(np.median(0.8 / grad[band]) * 255.0) if band.any() else None
    return {
        "coverage_pct": round(coverage, 2),
        "soft_edge_pct": round(soft, 2),
        "transition_px": None if transition is None else round(transition, 2),
    }


def new_session(path: Path) -> ort.InferenceSession:
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


def run_once(session, rgb: np.ndarray, grid: int, kind: str) -> np.ndarray:
    feed = to_input(rgb, grid)
    outputs = session.run(None, {session.get_inputs()[0].name: feed})
    raw = np.asarray(outputs[0]).reshape(grid, grid)
    probability = sigmoid(raw) if kind == "logits" else raw
    return clean_alpha(np.clip(probability, 0, 1), squashed(rgb, grid)) * 255.0


def measure_model(name: str) -> dict:
    path, grid, kind = MODELS[name]
    if not path.exists():
        return {"model": name, "skipped": f"missing {path}"}
    work = [(p, load_work(p)) for p in SAMPLES]
    result: dict = {
        "model": name,
        "grid": grid,
        "weights_mb": round(path.stat().st_size / 1e6, 2),
        "host": {"onnxruntime": ort.__version__, "threads": 1, "work_edge": WORK_EDGE},
    }

    reset_hwm()
    result["baseline_rss_mb"] = round(rss_mb(), 1)
    try:
        started = time.perf_counter()
        session = new_session(path)
        result["create_ms"] = round((time.perf_counter() - started) * 1000, 1)
        result["rss_after_create_mb"] = round(rss_mb(), 1)

        runs = []
        for sample_path, rgb in work:
            started = time.perf_counter()
            alpha = run_once(session, rgb, grid, kind)
            runs.append(
                {
                    "photo": sample_path.name,
                    "infer_ms": round((time.perf_counter() - started) * 1000, 1),
                    "rss_mb": round(rss_mb(), 1),
                    "metrics": metrics(alpha),
                }
            )
        result["runs"] = runs
        result["median_infer_ms"] = round(statistics.median(r["infer_ms"] for r in runs), 1)
        result["hwm_after_runs_mb"] = round(hwm_mb(), 1)

        started = time.perf_counter()
        run_once(session, work[0][1], grid, kind)
        result["reuse_infer_ms"] = round((time.perf_counter() - started) * 1000, 1)
        result["rss_after_reuse_mb"] = round(rss_mb(), 1)

        # The mobile hotfix pattern: build the same graph again while the first
        # session is still resident (a terminated worker whose arenas the browser
        # has not returned yet).
        reset_hwm()
        started = time.perf_counter()
        second = new_session(path)
        result["rebuild_while_live_ms"] = round((time.perf_counter() - started) * 1000, 1)
        result["hwm_rebuild_while_live_mb"] = round(hwm_mb(), 1)
        run_once(second, work[0][1], grid, kind)
        result["hwm_two_sessions_after_infer_mb"] = round(hwm_mb(), 1)
    except MemoryError:
        result["error"] = "MemoryError"
    except Exception as error:  # noqa: BLE001 - onnxruntime raises its own types
        result["error"] = f"{type(error).__name__}: {error}"
    finally:
        gc.collect()
        result["rss_after_gc_mb"] = round(rss_mb(), 1)
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(ROOT / "docs/qa/p01-mobile-repeated-inference/measure.json"))
    parser.add_argument("--model", default=None)
    args = parser.parse_args()
    name = args.model or "u2netp-320-fp32-compat"
    entry = measure_model(name)
    print(json.dumps(entry, indent=2))
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    existing = {}
    if out.exists():
        try:
            existing = json.loads(out.read_text())
        except json.JSONDecodeError:
            existing = {}
    models = {m.get("model"): m for m in existing.get("models", [])}
    models[name] = entry
    payload = {"models": [models[key] for key in MODELS if key in models]}
    out.write_text(json.dumps(payload, indent=2))
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
