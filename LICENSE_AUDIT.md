# LICENSE AUDIT — HD2Lab Film Studio (AGPilot0007)

Document Version: 1.0.0  
Audit Date: 2026-11-09  
Auditor: HD2Lab Quality & Legal Compliance  
Project: Film Studio (AGPilot0007)  
Target: Static Web Application (Commercial Permissive / GitHub Pages)

---

## 1. Executive Summary & Policy

Film Studio is an in-browser film color simulation and photo development application published under the **HD2Lab** brand.
The project policy strictly mandates:
1. Only permissively licensed open-source algorithms, specifications, and libraries (MIT, Apache-2.0, BSD-2/3-Clause, ISC) are permitted for bundling or direct distribution.
2. Viral copyleft licenses (GPL, AGPL, LGPL) are **strictly excluded** from runtime bundles. Specifically, LGPL/GPL HEIC decoders are excluded.
3. Proprietary closed-source camera simulation profiles (e.g. Adobe camera-matching RAF profiles, proprietary camera LUTs) are **strictly forbidden** from being bundled or presented as official camera assets.
4. All film profiles are original HD2Lab formulations (FS-001 through FS-009) technically grounded in published sensitometry, photographic color science, and open reference data.

---

## 2. Upstream Repositories Audited

| Repository | Remote URL | Commit / Tag | Declared License | Audit Outcome & Usage Gate |
|---|---|---|---|---|
| **Source A: Fuji-Recipe-Converter** | `https://github.com/sadziu/Fuji-Recipe-Converter` | `a6691ea0e880ddd5fd19d7ca2d48a502fb0e7e07` | MIT License | **APPROVED (Selective)**<br>• Permitted: Spline interpolation algorithm (Fritsch-Carlson), `.cube` format writer specification.<br>• **REJECTED / EXCLUDED**: `vendor/heic/` (LGPL-3.0 / GPL-3.0) and `vendor/tesseract/` (Apache-2.0 OCR) are completely omitted. |
| **Source B: EmulsionPresets** | `https://github.com/peva3/EmulsionPresets` | `0cdb71c60603867a046bc92c63617feec7894dd1` | MIT License | **APPROVED (Reference)**<br>• Permitted: Tonal curves, color grading hue/saturation data, grain characteristics, and sensitometric research notes.<br>• Restriction: No direct bundling of Adobe Camera Raw proprietary profile references. Only mathematical parameters and original LUT profiles derived from them are used. |
| **Source C: spectral_film_lut** | `https://github.com/JanLohse/spectral_film_lut` | `a15043f6fe2d365d0c359d22e0868076800916d9` | MIT License | **APPROVED (Methodology & Math)**<br>• Permitted: Color space transformation models (sRGB <-> Linear <-> XYZ), film D-log H characteristic curve modeling, 3D LUT generation formulas.<br>• Verification: All color math validated for standard sRGB working color space. |

---

## 3. Detailed Component Assessment

### 3.1 Fuji-Recipe-Converter
* **Author / Copyright**: Copyright (c) 2026 Sadziu and contributors
* **License**: MIT
* **Audit Details**:
  - Main codebase consists of vanilla JavaScript parsing and LUT calculation routines.
  - Subdirectory `vendor/heic/` contains `heic-to.js` licensed under LGPL-3.0 / GPL-3.0. In accordance with Section 3 and Section 9 of the Work Order, HEIC decoding is deferred and `vendor/heic/` is **100% excluded** from the Film Studio runtime.
  - Subdirectory `vendor/tesseract/` contains Tesseract.js (Apache-2.0) and binary trained models. These are unnecessary for photographic rendering and are **excluded**.
  - Reused algorithms: Monotone cubic spline (Fritsch-Carlson) implemented natively in clean TypeScript in `src/engine/color/toneCurve.ts`, and `.cube` format serialization in `src/engine/color/lutLoader.ts` and `tools/lut-generation/`.

### 3.2 EmulsionPresets
* **Author / Copyright**: Copyright (c) 2026 peva3
* **License**: MIT
* **Audit Details**:
  - Contains research dossiers (`research/*/characteristics.md`) and Adobe XMP presets analyzing physical film stocks.
  - XMP presets contain parametric tonal adjustments, split toning (ColorGrade highlight/shadow/midtone hue & saturation), channel mixer values, and grain specifications.
  - Integration: Extracted numerical parameters for tonal response, color grading, and selective saturation to parameterize the nine HD2Lab profiles. No proprietary Adobe profiles or camera manufacturer assets are included.

### 3.3 spectral_film_lut
* **Author / Copyright**: Copyright (c) 2026 Jan Lohse
* **License**: MIT
* **Audit Details**:
  - Python application implementing film sensitometry (characteristic curves, dye density, chemical development simulation) and `.cube` generation.
  - Mathematical models for toe/shoulder film response and trilinear interpolation verified and implemented in HD2Lab's Python LUT generation toolkit (`tools/lut-generation/generate_luts.py`) and WebGL2 GLSL shaders.
  - Dependencies used in dev-time tooling (NumPy, Scipy) are development-only and not bundled into the client web application.

---

## 4. Runtime Dependency Whitelist (Production App)

| Package | Version | License | Justification |
|---|---|---|---|
| `react` | `^19.0.0` | MIT | Core UI framework |
| `react-dom` | `^19.0.0` | MIT | DOM rendering |
| `zustand` | `^5.0.0` | MIT | Lightweight client-side reactive state management |
| `exifr` | `7.1.3` | MIT | Local DateTimeOriginal parsing; no external upload |
| `idb-keyval` | `^6.2.1` | Apache-2.0 | Minimalist IndexedDB key-value store for custom recipes |
| `lucide-react` | `^1.x` | ISC | Permissive icon library for camera & tool controls |
| `clsx` / `tailwind-merge` | `^2.x` | MIT | Utility class composition |

No non-permissive or viral licenses are present in `package.json`.

---

## 5. Distribution Approval

The technical architecture and color generation pipelines have been reviewed against commercial redistribution requirements. The 9 HD2Lab film profiles and the WebGL2 rendering engine are **APPROVED** for public release under permissive terms.

---

## 6. Model Asset Audit — Semantic Segmentation (WO-HF-04.3)

| Asset | Remote | Revision / File | Declared License | Outcome |
|---|---|---|---|---|
| **PP-MobileSeg-Base ADE20K (ONNX)** | `https://huggingface.co/srom5/pp-mobileseg-base-ade20k-onnx` | `pp-mobileseg-base.onnx` (24,139,151 B, SHA-256 `7ce5e6dd5ca4496bab5b995dc14b6c5218d48f75c0abbb5c90093473614c033f`) | Apache-2.0 (export card); upstream `PaddlePaddle/PaddleSeg` release/2.10 weights, Apache-2.0 | **APPROVED** — shipped in `public/models/`, verified by size + SHA-256 before the session is created; excluded from PWA precache |
| SegFormer-B0/B2 ADE20K (ONNX) | `https://huggingface.co/Xenova/segformer-b0-finetuned-ade-512-512` (export of `nvidia/segformer-b0-finetuned-ade-512-512`) | evaluated only, not committed | NVIDIA Source Code License for SegFormer — §3.3 limits the Work "only … for use non-commercially" | **REJECTED** — non-commercial restriction blocks product shipping |
| ADE20K class-name table | `https://github.com/CSAILVision/sceneparsing` (`objectInfo150.txt`) | class indices only | BSD-3-Clause (devkit/annotations); dataset images are non-commercial and are **not** used | **APPROVED (reference)** — only numeric indices are reproduced in source |

- Runtime for the model remains the already-audited `onnxruntime-web@1.31.1` (MIT) vendored under `public/ort/1.31.1/`.
- The model performs inference locally in a module worker; no image or mask is transmitted. No OpenCV.js or GPL/LGPL component was added.

---

## 6. Final release check — 2026-12-07 (WO-HF-05)

This section re-verifies the audit against the actual tree at the WO-HF-05 release candidate (branch `feature/hf-04-hybrid-local-masking`). It supersedes the package table in §4 where they differ.

### 6.1 Runtime npm dependencies (read from `node_modules/*/package.json`)

| Package | Version | License | Gate |
| --- | --- | --- | --- |
| react / react-dom | 19.3.1 | MIT | APPROVED |
| zustand | 5.1.0 | MIT | APPROVED |
| exifr | 7.1.3 | MIT | APPROVED (local EXIF parse only) |
| idb-keyval | 6.3.0 | Apache-2.0 | APPROVED |
| lucide-react | 0.475.0 | ISC | APPROVED |
| flashraw | 0.5.0 | MIT OR Apache-2.0 | APPROVED (MIT option; RAW decode in-browser) |
| mediabunny | 1.66.4 | MPL-2.0 | APPROVED as unmodified file-level copyleft; no Mediabunny file is patched, notice + source URL in `THIRD_PARTY_NOTICES.md` §Mediabunny |
| onnxruntime-web | 1.31.1 | MIT | APPROVED (vendored `public/ort/1.31.1/`, LICENSE included) |

No GPL, AGPL or LGPL package is present in the runtime bundle. `clsx`/`tailwind-merge` listed in §4 are not dependencies of this package.json; the table above is authoritative.

### 6.2 On-device model weights (served same-origin, not sent to a server)

| File | Bytes | SHA-256 (verified on disk) | License |
| --- | --- | --- | --- |
| `public/models/birefnet-lite-512-fp16.onnx` | 98,451,949 | `cdcc278ab17011c8507c83f368935527a7cde826dec4dff7f3dc6e18474f4a81` | MIT |
| `public/models/depth-anything-v2-small-q4f16.onnx` | 19,126,267 | `eca72971aea64216d767c70c534160de53b5435b588d362bac6dbd5a73f9bf1e` | Apache-2.0 |
| `public/models/pp-mobileseg-base-ade20k.onnx` | 24,139,151 | `7ce5e6dd5ca4496bab5b995dc14b6c5218d48f75c0abbb5c90093473614c033f` | Apache-2.0 |
| `public/models/u2netp.onnx` | 4,574,861 | `309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8` | Apache-2.0 |

All four are fetched lazily, verified by size + SHA-256 in the browser, cached in Cache Storage, and excluded from the PWA precache. None is trained or redistributed under a non-commercial clause; the SegFormer-B0 reject (NVIDIA non-commercial §3.3) from `semanticModel.ts` stays rejected.

### 6.3 Distribution conditions

- Static GitHub Pages build; no upload endpoint and no analytics of image data. Model inference runs in module workers on the user's device.
- WO-HF-05 adds no dependency, no model and no network transfer; it changes worker lifecycle, residency bookkeeping, the depth-texture upload key and the export readiness gate only.
- `THIRD_PARTY_NOTICES.md` ships in the build as `THIRD_PARTY_NOTICES.txt` (`vite.config.ts`) and is cached by the PWA.
- **Release gate: APPROVED for the public static build**, with the PO UAT items in `docs/uat/hf-05-release-stabilization.md` §4 still open (real-device GPU/memory behaviour, WebGPU path, quality-tier weights).
