/**
 * WO-HF-02 · WO-03 — monocular depth model registry.
 *
 * The product ships exactly one depth family: **Depth Anything V2 Small**
 * (Apache-2.0), selected in WO-02 after measuring every browser-viable
 * candidate on the runtime the app actually deploys (onnxruntime-web 1.31.1,
 * WASM, one thread). Two quantisations of the same checkpoint are registered:
 *
 *   - `depth-anything-v2-small-q4f16` — default. 19.1 MB, 392² desktop grid /
 *     336² phone grid, 2.2–2.8 s per frame on the evaluation host.
 *   - `depth-anything-v2-small-fp16` — quality option. 49.6 MB, same grids,
 *     measurably better on low-contrast edges.
 *
 * Depth Anything V2 Base is deliberately absent: it is CC-BY-NC-4.0 and cannot
 * be shipped. MiDaS v2.1 small is absent too — 256² only, and WO-02 measured it
 * separating foreground objects 1.75× worse than DA V2 Small.
 *
 * Everything here is metadata. The worker (`depth.worker.ts`) loads
 * `spec.weights` through the same verified Cache-Storage loader the matte
 * weights use, and the inference module turns the graph output into a
 * *relative* field (0 = nearest, 1 = farthest) with no metric conversion —
 * WO-03 forbids inventing metres from a relative depth model.
 */

export type DepthModelOutput = 'inverse-depth';

export interface DepthModelLicense {
  spdx: string;
  source: string;
  commercialUse: boolean;
}

export interface DepthModelWeights {
  /** Same-origin path served by the app (resolved against document.baseURI). */
  sameOrigin: string;
  /** Pinned upstream URL, provenance only. */
  url: string;
  bytes: number;
  sha256: string;
  quantization: string;
}

export interface DepthModelSpec {
  id: string;
  label: string;
  /** Grid long edge on a desktop-class device (multiple of 14). */
  inputSize: number;
  /** Grid long edge on a phone-class device (multiple of 14). */
  mobileInputSize: number;
  /** Input normalization: pixel/255 then (x - mean) / std. */
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
  /** Graph output semantics. DA V2 emits inverse depth (larger = nearer). */
  output: DepthModelOutput;
  /** Grid edge must be a multiple of this (ViT patch size). */
  gridMultiple: number;
  weights: DepthModelWeights;
  license: DepthModelLicense;
  runtime: {
    opset: number;
    provider: 'wasm' | 'webgpu';
    /** Measured on the evaluation host (2 vCPU, WASM 1 thread), per frame. */
    inferMsRange: readonly [number, number];
    sessionMs: number;
    notes: string;
  };
  /** Whether the pipeline may load this spec today. */
  selectable: boolean;
  blockers: readonly string[];
}

/** Depth Anything V2 preprocessing (ImageNet statistics, same as the matte). */
const DEPTH_MEAN = [0.485, 0.456, 0.406] as const;
const DEPTH_STD = [0.229, 0.224, 0.225] as const;

export const DEPTH_MODEL_SPECS: readonly DepthModelSpec[] = Object.freeze([
  {
    id: 'depth-anything-v2-small-q4f16',
    label: 'Depth Anything V2 Small (q4f16)',
    inputSize: 392,
    mobileInputSize: 336,
    mean: DEPTH_MEAN,
    std: DEPTH_STD,
    output: 'inverse-depth',
    gridMultiple: 14,
    weights: {
      sameOrigin: 'models/depth-anything-v2-small-q4f16.onnx',
      url: 'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/4472b736/onnx/model_q4f16.onnx',
      bytes: 19_126_267,
      sha256: 'eca72971aea64216d767c70c534160de53b5435b588d362bac6dbd5a73f9bf1e',
      quantization: 'q4f16 weights, fp32 input/output (19.1 MB)',
    },
    license: {
      spdx: 'Apache-2.0',
      source:
        'https://huggingface.co/onnx-community/depth-anything-v2-small (card: apache-2.0); upstream https://github.com/DepthAnything/Depth-Anything-V2 (Apache-2.0)',
      commercialUse: true,
    },
    runtime: {
      opset: 17,
      provider: 'wasm',
      inferMsRange: [2200, 2800],
      sessionMs: 1400,
      notes:
        'Default tier. 392² on desktop, 336² on a phone (both multiples of 14). Dynamic H×W grid; weights verified against the pinned sha256 before the session is built.',
    },
    selectable: true,
    blockers: Object.freeze([]),
  },
  {
    id: 'depth-anything-v2-small-fp16',
    label: 'Depth Anything V2 Small (fp16) — quality',
    inputSize: 392,
    mobileInputSize: 336,
    mean: DEPTH_MEAN,
    std: DEPTH_STD,
    output: 'inverse-depth',
    gridMultiple: 14,
    weights: {
      sameOrigin: 'models/depth-anything-v2-small-fp16.onnx',
      url: 'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/4472b736/onnx/model_fp16.onnx',
      bytes: 49_642_442,
      sha256: '2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04',
      quantization: 'fp16 weights, fp32 input/output (49.6 MB)',
    },
    license: {
      spdx: 'Apache-2.0',
      source:
        'https://huggingface.co/onnx-community/depth-anything-v2-small (card: apache-2.0); upstream https://github.com/DepthAnything/Depth-Anything-V2 (Apache-2.0)',
      commercialUse: true,
    },
    runtime: {
      opset: 17,
      provider: 'wasm',
      inferMsRange: [2100, 2800],
      sessionMs: 1800,
      notes:
        'Quality option (opt-in, 2.6× the download). Same graph and preprocessing, fp16 weights decoded by the WASM runtime.',
    },
    selectable: true,
    blockers: Object.freeze([]),
  },
]);

export const DEFAULT_DEPTH_MODEL_ID = 'depth-anything-v2-small-q4f16';

export type DepthQualityTier = 'default' | 'quality';

/** Model id for a tier, so the UI never spells an id. */
export function depthModelIdForTier(tier: DepthQualityTier): string {
  return tier === 'quality' ? 'depth-anything-v2-small-fp16' : DEFAULT_DEPTH_MODEL_ID;
}

export function depthQualityTierOf(id: string): DepthQualityTier {
  return id === 'depth-anything-v2-small-fp16' ? 'quality' : 'default';
}

export function findDepthModel(id: string): DepthModelSpec | null {
  return DEPTH_MODEL_SPECS.find((spec) => spec.id === id) ?? null;
}

/**
 * Returns the spec the worker may load. Throws for unknown ids, unpinned
 * weights and candidates that are not cleared for shipping, so a half-finished
 * model experiment cannot leak into a build.
 */
export function resolveDepthModel(id: string = DEFAULT_DEPTH_MODEL_ID): DepthModelSpec {
  const spec = findDepthModel(id);
  if (!spec) throw new Error(`Unknown depth model: ${id}`);
  if (!spec.selectable) throw new Error(`Depth model "${id}" is not selectable: ${spec.blockers.join('; ')}`);
  if (!spec.weights.sha256) throw new Error(`Depth model "${id}" has no pinned sha256`);
  return spec;
}

/** Input grid edge for this device, snapped to the model's patch multiple. */
export function depthInputSizeFor(
  spec: DepthModelSpec,
  device: { mobile?: boolean } = {},
): number {
  const edge = device.mobile === true ? spec.mobileInputSize : spec.inputSize;
  return snapDepthGrid(edge, spec.gridMultiple);
}

/** Smallest multiple of `multiple` that is at least `edge` (never 0). */
export function snapDepthGrid(edge: number, multiple = 14): number {
  const step = Math.max(1, Math.round(multiple));
  const value = Math.max(step, Math.round(edge));
  return Math.ceil(value / step) * step;
}

/** Weight download the first use costs, in MB, for UI copy. */
export function depthModelMegabytes(spec: DepthModelSpec = resolveDepthModel()): number {
  return Math.round(spec.weights.bytes / (1024 * 1024));
}
