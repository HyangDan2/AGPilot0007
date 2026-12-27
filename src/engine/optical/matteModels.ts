import { MATTE_SIZE, SUBJECT_MATTE_MODEL } from './subjectMatte';

/**
 * WO-HF-01.2 — matting model registry (model-swap seam, no behaviour change).
 *
 * The matte pipeline was written around one pinned checkpoint: a 512x512
 * BiRefNet_lite fp16 export (`SUBJECT_MATTE_MODEL`). WO-HF-01.2 removes the
 * 3.5 s click-to-alpha budget and evaluates larger grids / larger models, so
 * the pipeline needs a single place that answers "which model, at what input
 * size, with which preprocessing and output semantics".
 *
 * This module is that place. `SUBJECT_MATTE_MODEL` and `MATTE_SIZE` stay the
 * description of the original 512 checkpoint (and the source of truth for
 * `tests/subject-matte.test.ts`), while the inference path now asks this
 * registry which model it may load. That checkpoint is also the default
 * (`DEFAULT_MATTE_MODEL_ID`), so registry, worker grid and `maskUiStore` all
 * agree on 512. The runtime chain the worker actually walks is:
 *
 *   1. 512 FP16 (`SUBJECT_MATTE_MODEL`, the default) on a `shader-f16` adapter
 *   2. 512 FP32 (`birefnet-lite-512-fp32-compat`) when the adapter cannot run fp16 weights
 *   3. U2-Netp 320 (`u2netp-320-fp32-compat`) on WASM if neither 512 graph builds
 *
 * The measured 1024 exports stay in the registry as selectable candidates for a
 * later, qualified swap, but none of them is loaded unless a caller asks for it
 * by id. The seam is:
 *
 * 1. `initialize()` loads `spec.weights` instead of `SUBJECT_MATTE_MODEL`
 *    (same `loadMatteWeights` options: url, bytes, sha256).
 * 2. Grid-sized canvases use `spec.inputSize` instead of `MATTE_SIZE`
 *    (`squareRgba`, `cropRgba`, `mergeCropAlpha`, and the `lowSize` passed to
 *    `refineMatteAlpha` / `cleanMatteAlpha`).
 * 3. Output decoding uses `spec.output` ('logits' → sigmoid, 'probability').
 * 4. The mask store's `matteWidth/Height` must follow the grid, not a constant
 *    (see `src/stores/maskUiStore.ts`) — that is the one place the 512
 *    assumption escapes the worker. Manual correction strokes are rasterized
 *    on the same grid (`strokeCoverage(masks, gridEdge)` in `LensBlurPanel`).
 *
 * Licenses were verified from the upstream repositories (links in
 * `docs/qa/hf01_2/README.md` §3). Only specs with `selectable: true` may be
 * loaded: a candidate is never wired in by accident.
 */

export type MatteModelOutput = 'logits' | 'probability';

export interface MatteModelLicense {
  /** SPDX identifier as published by the upstream repository/model card. */
  spdx: string;
  /** Where the license was read from (upstream repo LICENSE or model card). */
  source: string;
  /** False for non-commercial / research-only terms, which block app shipping. */
  commercialUse: boolean;
}

export interface MatteModelWeights {
  /** Same-origin path served by the app (resolved against document.baseURI). */
  sameOrigin: string;
  /** Pinned upstream URL, provenance only. */
  url: string;
  bytes: number;
  /** Empty for candidates that have not been pinned into `public/models` yet. */
  sha256: string;
  quantization: string;
}

export interface MatteModelSpec {
  id: string;
  label: string;
  /** Input grid edge (square squash), i.e. the alpha grid before refinement. */
  inputSize: number;
  output: MatteModelOutput;
  /** Input normalization: pixel/255 then (x - mean) / std, ImageNet by default. */
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
  weights: MatteModelWeights;
  license: MatteModelLicense;
  /** Execution notes from WO-HF-01.2 (browser feasibility, opset, cost). */
  runtime: {
    opset: number;
    /** Graph node count, a proxy for WebGPU session-build cost. */
    nodes: number;
    provider: 'webgpu' | 'wasm';
    notes: string;
  };
  /** Whether the pipeline may load this spec today. */
  selectable: boolean;
  /** Why a spec is not selectable (license, size, unmeasured). */
  blockers: readonly string[];
}

/**
 * Model the pipeline loads when no id is given: the shipped 512 FP16 checkpoint
 * that `subjectMatte.ts` describes. `selectRuntimeMatteModel` keeps it as the
 * first runtime choice and only steps down to 512 FP32 / U2-Netp 320 when the
 * adapter cannot run it, so the default here is the primary model, not the
 * last resort. The 1024 exports of the HF-01.2 round are reachable by id
 * (`resolveMatteModel('birefnet-lite-1024-fp32')`) but are not the default.
 */
export const DEFAULT_MATTE_MODEL_ID = SUBJECT_MATTE_MODEL.id;

/**
 * WO-HF-01.2 candidates, measured on 5 cases with the app's own post-processing
 * (see `docs/qa/hf01_2/README.md`). Numbers are recorded next to the spec so a
 * future change can be argued from evidence instead of re-measuring.
 */
export const MATTE_MODEL_SPECS: readonly MatteModelSpec[] = Object.freeze([
  {
    id: SUBJECT_MATTE_MODEL.id,
    label: 'BiRefNet_lite 512 (fp16) — shipped',
    inputSize: MATTE_SIZE,
    output: 'logits',
    mean: SUBJECT_MATTE_MODEL.mean,
    std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: SUBJECT_MATTE_MODEL.sameOrigin,
      url: SUBJECT_MATTE_MODEL.url,
      bytes: SUBJECT_MATTE_MODEL.bytes,
      sha256: SUBJECT_MATTE_MODEL.sha256,
      quantization: SUBJECT_MATTE_MODEL.quantization,
    },
    license: {
      spdx: 'MIT',
      source: 'https://github.com/ZhengPeng7/BiRefNet/blob/main/LICENSE (export card: https://huggingface.co/shozebDev/birefnet-lite-512-onnx)',
      commercialUse: true,
    },
    runtime: {
      opset: 17,
      nodes: 17490,
      provider: 'webgpu',
      notes: 'Shipped path. WebGPU + fp16 weights; browser time not measured on this host (no shader-f16 adapter).',
    },
    selectable: true,
    blockers: Object.freeze([]),
  },
  {
    // Id kept from the HF-01.2 evaluation round (tests and the QA report cite it),
    // but the weights are the fp16 export: same architecture, half the download.
    // Selectable candidate only — the pipeline default is the 512 checkpoint.
    id: 'birefnet-lite-1024-fp32',
    label: 'BiRefNet_lite 1024 (fp16 export) — pinned',
    inputSize: 1024,
    output: 'logits',
    mean: SUBJECT_MATTE_MODEL.mean,
    std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: 'models/birefnet-lite-1024-fp16.onnx',
      url: 'https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model_fp16.onnx',
      // sha256/bytes are the Hugging Face LFS object for onnx/model_fp16.onnx.
      bytes: 114_538_221,
      sha256: 'd39b897ceb16ae654c1731f3dba0cf9b368d9cae74b5a57459b455cc8bfec402',
      quantization: 'fp16 weights, fp32 input/output (114.5 MB)',
    },
    license: {
      spdx: 'MIT',
      source: 'https://huggingface.co/onnx-community/BiRefNet_lite-ONNX (card license: mit; upstream ZhengPeng7/BiRefNet_lite MIT)',
      commercialUse: true,
    },
    runtime: {
      opset: 17,
      nodes: 16400,
      provider: 'webgpu',
      notes:
        '4x the grid of the shipped model with the same preprocessing (same family, same logits output). The evaluation host CPU cannot run it inside the 2 GB RLIMIT_DATA (full-res decoder buffer at 1024 is ~784 MB), so browser time/VRAM must be measured on a real WebGPU desktop.',
    },
    selectable: true,
    blockers: Object.freeze([]),
  },
  {
    id: 'birefnet-lite-1024-fp32-compat',
    label: 'BiRefNet_lite 1024 (FP32 compatibility)',
    inputSize: 1024,
    output: 'logits',
    mean: SUBJECT_MATTE_MODEL.mean,
    std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: 'models/birefnet-lite-1024-fp32.onnx',
      url: 'https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx',
      bytes: 224_005_088,
      sha256: '5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333',
      quantization: 'fp32',
    },
    license: {
      spdx: 'MIT',
      source: 'https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/blob/main/onnx/model.onnx',
      commercialUse: true,
    },
    runtime: {
      opset: 17,
      nodes: 0,
      provider: 'webgpu',
      notes: 'FP32 compatibility path for adapters without shader-f16; actual browser memory and execution remain to be qualified.',
    },
    selectable: true,
    blockers: Object.freeze([]),
  },
  {
    id: 'birefnet-lite-512-fp32-compat',
    label: 'BiRefNet Lite 512 FP32 (browser compatible)',
    inputSize: 512, output: 'logits',
    mean: SUBJECT_MATTE_MODEL.mean, std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: 'models/birefnet-lite-512-fp32.onnx',
      url: 'https://huggingface.co/studioludens/birefnet-lite-512/resolve/962e67969ec6acec9c19fab76acee4f5e22e990c/onnx/model.onnx',
      bytes: 191_877_254,
      sha256: '1cb0fb360dadd15af77c639085d77a9df67db0c64315560c3de005f676345ac2',
      quantization: 'fp32',
    },
    license: { spdx: 'MIT', source: 'https://huggingface.co/studioludens/birefnet-lite-512', commercialUse: true },
    runtime: { opset: 17, nodes: 17488, provider: 'webgpu', notes: 'Browser-oriented 512 graph, reduced binding count; device qualification pending.' },
    selectable: true, blockers: Object.freeze([]),
  },
  {
    id: 'u2netp-320-fp32-compat',
    label: 'U2-Netp 320 FP32 (lightweight CPU fallback)',
    inputSize: 320, output: 'probability',
    mean: SUBJECT_MATTE_MODEL.mean, std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: 'models/u2netp.onnx',
      url: 'https://huggingface.co/edgetools/u2netp/resolve/25dee37ab19c5b6ad64ba6578eba63f1ae07720c/u2netp.onnx',
      bytes: 4_574_861,
      sha256: '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8',
      quantization: 'fp32',
    },
    license: { spdx: 'Apache-2.0', source: 'https://huggingface.co/edgetools/u2netp', commercialUse: true },
    runtime: { opset: 11, nodes: 0, provider: 'wasm', notes: 'Lightweight saliency fallback; lower detail quality, not equivalent to BiRefNet.' },
    selectable: true, blockers: Object.freeze([]),
  },
  {
    id: 'modnet-512-fp16',
    label: 'MODNet 512 (Balanced · fp16)',
    inputSize: 512,
    output: 'probability',
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    weights: {
      sameOrigin: 'models/modnet-512-fp16.onnx',
      url: 'https://huggingface.co/Xenova/modnet/resolve/fa2fa546052fba4c08921230a26cc69a333fca12/onnx/model_fp16.onnx',
      bytes: 12_984_781,
      sha256: '25f165da9bfd30830a575f1f0490f1acd995975cb349bc02f3d79332e1fe5cf6',
      quantization: 'fp16 weights, fp32 input/output (12.4 MB)',
    },
    license: {
      spdx: 'Apache-2.0',
      source: 'https://github.com/ZHKKKe/MODNet/blob/master/LICENSE (ONNX export: https://huggingface.co/Xenova/modnet)',
      commercialUse: true,
    },
    runtime: {
      opset: 11,
      nodes: 0,
      provider: 'wasm',
      notes: 'MobileNetV2 portrait/subject matting at 512²; runs cleanly on WASM for mobile and desktop without a WebGPU arena.',
    },
    selectable: true,
    blockers: Object.freeze([]),
  },
  {
    id: 'birefnet-general-1024-fp16',
    label: 'BiRefNet general 1024 (fp16) — candidate',
    inputSize: 1024,
    output: 'logits',
    mean: SUBJECT_MATTE_MODEL.mean,
    std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: 'models/birefnet-general-1024-fp16.onnx',
      url: 'https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model_fp16.onnx',
      bytes: 489_666_272,
      sha256: '',
      quantization: 'fp32 export 972.7 MB; fp16 489.7 MB',
    },
    license: {
      spdx: 'MIT',
      source: 'https://github.com/ZhengPeng7/BiRefNet/blob/main/LICENSE',
      commercialUse: true,
    },
    runtime: {
      opset: 17,
      nodes: 22014,
      provider: 'webgpu',
      notes:
        'Quality leader class, but 5x the shipped download and 22k nodes; fp32 and int8 (202 MB, weights-only quantisation) both exceed the 2 GB host limit at 1024.',
    },
    selectable: false,
    blockers: Object.freeze(['490 MB download is out of budget for a PWA model fetch', 'Not measured (host memory)']),
  },
  {
    id: 'isnet-general-1024',
    label: 'IS-Net general 1024 (fp32) — candidate, measured',
    inputSize: 1024,
    output: 'probability',
    mean: [128, 128, 128],
    std: [256, 256, 256],
    weights: {
      sameOrigin: 'models/isnet-general-1024-fp16.onnx',
      url: 'https://huggingface.co/imgly/isnet-general-onnx/resolve/main/onnx/model_fp16.onnx',
      bytes: 88_150_000,
      sha256: '',
      quantization: 'fp32 export 176.1 MB measured; fp16 export 88.2 MB not yet pinned',
    },
    license: {
      spdx: 'MIT',
      source: 'https://huggingface.co/imgly/isnet-general-onnx (card license: mit); architecture upstream xuebinqin/DIS Apache-2.0',
      commercialUse: true,
    },
    runtime: {
      opset: 15,
      nodes: 593,
      provider: 'webgpu',
      notes:
        'Runs at 1024 on CPU in 2.7 s (peak RSS 859 MB) because the graph is a 593-node U2Net-style net with no window attention. Preprocessing differs: pixels 0-255, mean 128 / std 256, output already sigmoid.',
    },
    selectable: false,
    blockers: Object.freeze([
      'Second architecture: different preprocessing and output semantics',
      'Not pinned (sha256/bytes)',
      'PO decision pending',
    ]),
  },
  {
    id: 'rmbg-2.0-1024',
    label: 'RMBG-2.0 1024 — rejected (license)',
    inputSize: 1024,
    output: 'probability',
    mean: SUBJECT_MATTE_MODEL.mean,
    std: SUBJECT_MATTE_MODEL.std,
    weights: {
      sameOrigin: '',
      url: 'https://huggingface.co/briaai/RMBG-2.0',
      bytes: 366_090_000,
      sha256: '',
      quantization: 'int8 366.1 MB; fp16 513.6 MB; fp32 1024.3 MB',
    },
    license: {
      spdx: 'bria-rmbg-2.0',
      source: 'https://huggingface.co/briaai/RMBG-2.0 (card license: bria-rmbg-2.0 → CC BY-NC 4.0)',
      commercialUse: false,
    },
    runtime: {
      opset: 0,
      nodes: 0,
      provider: 'webgpu',
      notes: 'Gated repository; not downloaded and not measured. Excluded by license alone.',
    },
    selectable: false,
    blockers: Object.freeze(['Non-commercial license (CC BY-NC 4.0) forbids shipping in the app']),
  },
]);

/** Input grid edge of the model the pipeline loads (for main-thread callers). */
export const DEFAULT_MATTE_GRID_SIZE = findMatteModel(DEFAULT_MATTE_MODEL_ID)?.inputSize ?? MATTE_SIZE;

export function findMatteModel(id: string): MatteModelSpec | null {
  return MATTE_MODEL_SPECS.find((spec) => spec.id === id) ?? null;
}

/**
 * Returns the spec the pipeline may load. Throws for unknown ids and for
 * candidates that are registered but not cleared for shipping, so a half-done
 * model experiment cannot leak into a build.
 */
export function resolveMatteModel(id: string = DEFAULT_MATTE_MODEL_ID): MatteModelSpec {
  const spec = findMatteModel(id);
  if (!spec) throw new Error(`Unknown matte model: ${id}`);
  if (!spec.selectable) {
    throw new Error(`Matte model "${id}" is not selectable: ${spec.blockers.join('; ')}`);
  }
  if (!spec.weights.sha256) {
    throw new Error(`Matte model "${id}" has no pinned sha256`);
  }
  return spec;
}

/** Weight download the first use costs, in MB, for UI copy. */
export function matteModelMegabytes(spec: MatteModelSpec = resolveMatteModel()): number {
  return Math.round(spec.weights.bytes / (1024 * 1024));
}

/**
 * First model the worker tries: 512 FP16 on a `shader-f16` adapter, otherwise the
 * 512 FP32 browser graph. Never the stock 1024 export (`matte.worker.ts` falls
 * back to U2-Netp 320 on WASM if this one cannot build).
 */
export function selectRuntimeMatteModel(hasShaderF16: boolean): MatteModelSpec {
  return resolveMatteModel(hasShaderF16 ? SUBJECT_MATTE_MODEL.id : 'birefnet-lite-512-fp32-compat');
}
