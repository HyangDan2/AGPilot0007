import { MATTE_SIZE, SUBJECT_MATTE_MODEL, alphaFromLogits } from './subjectMatte';
import type { MatteModelOutput } from './matteModels';

/** Subset of the onnxruntime-web API the matte pipeline uses. */
export interface OrtTensorLike {
  readonly data: Float32Array;
  readonly dims: readonly number[];
  /**
   * onnxruntime-web keeps the tensor in a WebGPU/WASM allocation until it is
   * disposed. iOS WebKit kills the tab instead of throwing when that memory is
   * exhausted, so every tensor created here is released explicitly.
   */
  dispose?: () => void;
}

export interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
  /** Frees the GPU/WASM session (weights, kernels, arenas) before the worker dies. */
  release?: () => Promise<void>;
}

export interface OrtModuleLike {
  env: {
    wasm: {
      wasmPaths: string | { mjs?: string; wasm?: string };
      numThreads: number;
      simd: boolean;
      wasmBinary?: ArrayBuffer;
    };
    webgpu?: { powerPreference?: 'low-power' | 'high-performance' };
  };
  Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown;
  InferenceSession: {
    create(weights: Uint8Array, options: Record<string, unknown>): Promise<OrtSessionLike>;
  };
}

/**
 * The parts of a `MatteModelSpec` (`matteModels.ts`) the tensor path needs: grid
 * edge, preprocessing and output semantics. A spec is passed as-is.
 */
export interface MatteRunSpec {
  inputSize: number;
  output: MatteModelOutput;
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
}

/** The shipped 512 checkpoint, for callers that do not hold a registry spec. */
export const SUBJECT_MATTE_RUN_SPEC: MatteRunSpec = Object.freeze({
  inputSize: MATTE_SIZE,
  output: 'logits',
  mean: SUBJECT_MATTE_MODEL.mean,
  std: SUBJECT_MATTE_MODEL.std,
});

/**
 * Normalizes RGBA pixels (already resized to `size` x `size`) into the NCHW
 * float32 tensor the model expects. Pure so it is unit-testable off-browser.
 */
export function prepareInput(
  pixels: Uint8ClampedArray,
  size = MATTE_SIZE,
  norm: Pick<MatteRunSpec, 'mean' | 'std'> = SUBJECT_MATTE_MODEL,
): Float32Array {
  const plane = size * size;
  if (pixels.length !== plane * 4) {
    throw new Error(`Expected ${plane * 4} RGBA bytes, received ${pixels.length}`);
  }
  const input = new Float32Array(3 * plane);
  const { mean, std } = norm;
  for (let index = 0; index < plane; index++) {
    const offset = index * 4;
    input[index] = (pixels[offset] / 255 - mean[0]) / std[0];
    input[plane + index] = (pixels[offset + 1] / 255 - mean[1]) / std[1];
    input[2 * plane + index] = (pixels[offset + 2] / 255 - mean[2]) / std[2];
  }
  return input;
}

/**
 * 8-bit soft alpha from the session output. `output` says whether the graph
 * emits logits (sigmoid applied) or already-sigmoid probabilities.
 */
export function alphaFromModelOutput(
  output: OrtTensorLike,
  size = MATTE_SIZE,
  kind: MatteModelOutput = 'logits',
): Uint8Array {
  const plane = size * size;
  if (output.data.length !== plane) {
    throw new Error(`Unexpected matte output length ${output.data.length}`);
  }
  return alphaFromLogits(output.data, kind === 'logits');
}

/** Best-effort release of an ORT tensor; older builds have no `dispose`. */
export function disposeTensor(tensor: OrtTensorLike | null | undefined): void {
  try {
    tensor?.dispose?.();
  } catch {
    // Releasing twice (or on a dead GPU device) must never fail a run.
  }
}

export async function runMatte(
  ort: OrtModuleLike,
  session: OrtSessionLike,
  pixels: Uint8ClampedArray,
  spec: MatteRunSpec = SUBJECT_MATTE_RUN_SPEC,
): Promise<Uint8Array> {
  const { inputSize } = spec;
  const tensor = new ort.Tensor('float32', prepareInput(pixels, inputSize, spec), [
    1,
    3,
    inputSize,
    inputSize,
  ]) as OrtTensorLike;
  try {
    const outputs = await session.run({ [session.inputNames[0]]: tensor });
    const output = outputs[session.outputNames[0]];
    try {
      return alphaFromModelOutput(output, inputSize, spec.output);
    } finally {
      // The 8-bit alpha is already copied out, so the GPU tensor can go now.
      disposeTensor(output);
      for (const key of Object.keys(outputs)) {
        if (outputs[key] !== output) disposeTensor(outputs[key]);
      }
    }
  } finally {
    disposeTensor(tensor);
  }
}

/**
 * Vendored onnxruntime-web 1.31.1 WebGPU build. Served same-origin from the
 * app (public/ort/1.31.1/), imported lazily in the worker on first use — never
 * at boot and never from a CDN. This build resolves its WASM assets
 * (ort-wasm-simd-threaded.asyncify.mjs/.wasm) from the same directory.
 */
export const MATTE_ORT_PATH = 'ort/1.31.1/ort.webgpu.min.mjs';

/** WASM pair this pinned WebGPU build resolves from the module directory. */
export const MATTE_ORT_WASM_MJS = 'ort-wasm-simd-threaded.asyncify.mjs';
export const MATTE_ORT_WASM = 'ort-wasm-simd-threaded.asyncify.wasm';

/** Cache Storage bucket for the vendored runtime, so a second use works offline. */
export const MATTE_ORT_CACHE = 'ort-web-1.31.1';

export function wasmPathsFor(ortUrl: string): string {
  const resolved = new URL(ortUrl, typeof location === 'undefined' ? 'http://localhost/' : location.href);
  resolved.search = '';
  resolved.hash = '';
  return resolved.href.replace(/[^/]*$/, '');
}

async function fetchCached(url: string): Promise<Response> {
  const storage = (self as unknown as { caches?: CacheStorage }).caches;
  const cache = storage ? await storage.open(MATTE_ORT_CACHE) : null;
  const hit = cache ? await cache.match(url) : undefined;
  if (hit) return hit;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load onnxruntime-web asset (${response.status}): ${url}`);
  }
  if (cache) await cache.put(url, response.clone());
  return response;
}

/**
 * Loads the vendored runtime through Cache Storage and imports it from a blob,
 * with the wasm supplied in memory. This keeps the second use working offline
 * without relying on HTTP cache or a service-worker route.
 */
export async function importOrt(url: string): Promise<OrtModuleLike> {
  if (!url) throw new Error('onnxruntime-web URL was not provided');
  const base = wasmPathsFor(url);
  const moduleResponse = await fetchCached(url);
  const mjsResponse = await fetchCached(new URL(MATTE_ORT_WASM_MJS, base).href);
  const wasmResponse = await fetchCached(new URL(MATTE_ORT_WASM, base).href);
  const wasmBinary = await wasmResponse.arrayBuffer();
  const moduleUrl = URL.createObjectURL(
    new Blob([await moduleResponse.text()], { type: 'text/javascript' }),
  );
  const mjsUrl = URL.createObjectURL(new Blob([await mjsResponse.text()], { type: 'text/javascript' }));

  let ort: OrtModuleLike;
  try {
    const module = (await import(/* @vite-ignore */ moduleUrl)) as unknown as OrtModuleLike & {
      default?: OrtModuleLike;
    };
    ort = (module.default ?? module) as OrtModuleLike;
  } finally {
    // The module is evaluated; the blob backing it is dead weight from here on
    // (and on iOS it is a retained copy of the whole runtime source).
    URL.revokeObjectURL(moduleUrl);
  }
  if (!ort?.InferenceSession) throw new Error('onnxruntime-web module did not load');
  ort.env.wasm.wasmPaths = { mjs: mjsUrl };
  ort.env.wasm.wasmBinary = wasmBinary;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;
  return ort;
}
