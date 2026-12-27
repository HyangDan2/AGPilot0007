#!/usr/bin/env python3
"""WO-HF-01.3 QA gallery builder.

Reads the UAT evidence captured by `tools/qa/hf013-uat.mjs` and writes the
public gallery under `docs/qa/hf01_3/`:

  * original / alpha mask / blur result / export result per case
  * edge zoom crop (2x) centred on the strongest matte edge
  * PC + mobile UI screenshots
  * metrics.json: subject-sharpness retention and background blur factor

    python3 tools/qa/hf013-gallery.py --raw /workspace/downloads/hf01-3-qa/raw \
        --out docs/qa/hf01_3
"""
import argparse
import json
import os
import shutil

import numpy as np
from PIL import Image

CASES = [
    ("portrait", "uat01", "인물 (UAT-01)"),
    ("cup", "uat02", "오브젝트 (UAT-02)"),
    # Fallback-model limitation case: thin bicycle frame is not segmented by the
    # 320 saliency fallback, which is why the composite follows the matte it got.
    ("object", "uat02b", "오브젝트 실패 사례 (자전거)"),
]


def laplacian_variance(gray: np.ndarray) -> float:
    kernel = np.array([[0, 1, 0], [1, -4, 1], [0, 1, 0]], dtype=np.float32)
    h, w = gray.shape
    if h < 3 or w < 3:
        return 0.0
    out = (
        kernel[1, 1] * gray[1:-1, 1:-1]
        + kernel[0, 1] * gray[:-2, 1:-1]
        + kernel[2, 1] * gray[2:, 1:-1]
        + kernel[1, 0] * gray[1:-1, :-2]
        + kernel[1, 2] * gray[1:-1, 2:]
    )
    return float(out.var())


def region_mask(alpha: np.ndarray, width: int, height: int) -> tuple[np.ndarray, np.ndarray]:
    resized = np.asarray(Image.fromarray(alpha).resize((width, height), Image.BILINEAR), dtype=np.float32) / 255.0
    return resized > 0.75, resized < 0.25


def edge_center(alpha: np.ndarray) -> tuple[int, int]:
    """Matte edge with the strongest coverage gradient, in alpha pixel space."""
    a = alpha.astype(np.float32) / 255.0
    gy, gx = np.gradient(a)
    magnitude = np.hypot(gx, gy)
    # Ignore the frame border: the matte edge is what the PO needs to inspect.
    h, w = magnitude.shape
    margin_y, margin_x = h // 12, w // 12
    inner = magnitude[margin_y : h - margin_y, margin_x : w - margin_x]
    y, x = np.unravel_index(int(np.argmax(inner)), inner.shape)
    return int(x + margin_x), int(y + margin_y)


def save_jpeg(image: Image.Image, path: str, max_width: int = 1280, quality: int = 84) -> None:
    if image.width > max_width:
        height = round(image.height * max_width / image.width)
        image = image.resize((max_width, height), Image.LANCZOS)
    image.convert("RGB").save(path, "JPEG", quality=quality, optimize=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", default="/workspace/downloads/hf01-3-qa/raw")
    parser.add_argument("--out", default="docs/qa/hf01_3")
    args = parser.parse_args()
    img_dir = os.path.join(args.out, "img")
    os.makedirs(img_dir, exist_ok=True)

    metrics = {"cases": []}
    for case, prefix, label in CASES:
        raw = os.path.join(args.raw, case)
        if not os.path.isdir(raw):
            print(f"[gallery] skip missing case: {case}")
            continue
        report = {}
        report_path = os.path.join(raw, "report-blur.json")
        if os.path.exists(report_path):
            with open(report_path, encoding="utf-8") as handle:
                report = json.load(handle)
        source_path = report.get("photo")
        original = (
            Image.open(source_path).convert("RGB")
            if source_path and os.path.exists(source_path)
            else Image.open(os.path.join(raw, "01-original.png")).convert("RGB")
        )
        export = Image.open(os.path.join(raw, "05-export.png")).convert("RGB")
        native_alpha_path = os.path.join(raw, "03-alpha-native.png")
        alpha_source = native_alpha_path if os.path.exists(native_alpha_path) else os.path.join(raw, "03-alpha-alpha.png")
        alpha = Image.open(alpha_source).convert("L")
        blur_preview = Image.open(os.path.join(raw, "04-blur.png")).convert("RGB")
        preview_before = Image.open(os.path.join(raw, "01-original.png")).convert("RGB")

        save_jpeg(original, os.path.join(img_dir, f"{prefix}-original.jpg"))
        save_jpeg(blur_preview, os.path.join(img_dir, f"{prefix}-preview.jpg"))
        save_jpeg(export, os.path.join(img_dir, f"{prefix}-export.jpg"))
        # Alpha is fine as PNG: it is a binary-ish mask that JPEG would smear.
        alpha.save(os.path.join(img_dir, f"{prefix}-alpha.png"))

        # Edge zoom: 2x crop of the export around the strongest matte boundary.
        ax, ay = edge_center(np.asarray(alpha))
        ex = round(ax * export.width / alpha.width)
        ey = round(ay * export.height / alpha.height)
        half = max(90, round(min(export.width, export.height) * 0.11))
        box = (
            max(0, ex - half),
            max(0, ey - half),
            min(export.width, ex + half),
            min(export.height, ey + half),
        )
        crop = export.crop(box).resize(((box[2] - box[0]) * 2, (box[3] - box[1]) * 2), Image.LANCZOS)
        save_jpeg(crop, os.path.join(img_dir, f"{prefix}-edge-zoom.jpg"), max_width=900)

        # Metrics compare the preview canvas before/after the blur: same size,
        # same grade, so the only difference is the lens stage itself.
        subject, background = region_mask(np.asarray(alpha), blur_preview.width, blur_preview.height)
        before_gray = np.asarray(preview_before.convert("L"), dtype=np.float32) / 255.0
        after_gray = np.asarray(blur_preview.convert("L"), dtype=np.float32) / 255.0
        resized_original = before_gray
        export_gray = after_gray

        def var(gray: np.ndarray, mask: np.ndarray) -> float:
            if not mask.any():
                return 0.0
            isolated = np.where(mask, gray, np.nan).astype(np.float32)
            filled = np.nan_to_num(isolated)
            return laplacian_variance(filled)

        subject_before = var(resized_original, subject)
        subject_after = var(export_gray, subject)
        background_before = var(resized_original, background)
        background_after = var(export_gray, background)
        metrics["cases"].append(
            {
                "case": case,
                "label": label,
                "exportSize": [export.width, export.height],
                "previewSize": [blur_preview.width, blur_preview.height],
                "alphaSize": [alpha.width, alpha.height],
                "subjectCoverage": float(subject.mean()),
                "edgeZoomBox": box,
                "sharpness": {
                    "subjectBefore": subject_before,
                    "subjectAfter": subject_after,
                    "subjectRetention": subject_after / subject_before if subject_before else None,
                    "backgroundBefore": background_before,
                    "backgroundAfter": background_after,
                    "backgroundBlurFactor": background_after / background_before if background_before else None,
                },
            }
        )
        print(f"[gallery] {case}: subject retention "
              f"{(subject_after / subject_before if subject_before else 0):.3f}, background factor "
              f"{(background_after / background_before if background_before else 0):.3f}")

    # UI evidence: PC + mobile shells.
    ui_pairs = [
        ("portrait/01-ui-original.png", "uat01-ui-pc-before.png"),
        ("portrait/04-ui-blur.png", "uat01-ui-pc-blur.png"),
        ("portrait/02-ui-panel-clean.png", "uat01-ui-pc-panel.png"),
        ("portrait-mobile/02-ui-panel-clean.png", "uat03-ui-mobile-panel.png"),
        ("portrait-mobile/04-ui-blur.png", "uat03-ui-mobile-blur.png"),
        ("portrait/06-ui-brush.png", "uat01-ui-brush.png"),
        ("portrait/06-brush-after.png", "uat01-brush-result.png"),
    ]
    for source, target in ui_pairs:
        path = os.path.join(args.raw, source)
        if os.path.exists(path):
            save_jpeg(Image.open(path), os.path.join(img_dir, target.replace(".png", ".jpg")), max_width=1100)

    with open(os.path.join(args.out, "metrics.json"), "w", encoding="utf-8") as handle:
        json.dump(metrics, handle, ensure_ascii=False, indent=2)
    print(f"[gallery] wrote {img_dir} and metrics.json")


if __name__ == "__main__":
    main()
