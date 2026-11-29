import { MATTE_SIZE, SUBJECT_MATTE_MODEL, alphaFromLogits } from './subjectMatte';

/** Subset of the onnxruntime-web API the matte pipeline uses. */
export interface OrtTensorLike {
  readonly data: Float32Array;
  readonly dims: readonly number[];
}

export interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
}

export interface OrtModuleLike {
  env: {
    wasm: { wasmPaths: string; numThreads: number; simd: boolean };
    webgpu?: { powerPreference?: 'low-power' | 'high-performance' };
  };
  Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown;
  InferenceSession: {
    create(weights: Uint8Array, options: Record<string, unknown>): Promise<OrtSessionLike>;
  };
}

/**
 * Normalizes RGBA pixels (already resized to `size` x `size`) into the NCHW
 * float32 tensor BiRefNet expects. Pure so it is unit-testable off-browser.
 */
export function prepareInput(pixels: Uint8ClampedArray, size = MATTE_SIZE): Float32Array {
  const plane = size * size;
  if (pixels.length !== plane * 4) {
    throw new Error(`Expected ${plane * 4} RGBA bytes, received ${pixels.length}`);
  }
  const input = new Float32Array(3 * plane);
  const { mean, std } = SUBJECT_MATTE_MODEL;
  for (let index = 0; index < plane; index++) {
    const offset = index * 4;
    input[index] = (pixels[offset] / 255 - mean[0]) / std[0];
    input[plane + index] = (pixels[offset + 1] / 255 - mean[1]) / std[1];
    input[2 * plane + index] = (pixels[offset + 2] / 255 - mean[2]) / std[2];
  }
  return input;
}

/** 8-bit soft alpha from the session output (logits for this export). */
export function alphaFromModelOutput(output: OrtTensorLike): Uint8Array {
  const plane = MATTE_SIZE * MATTE_SIZE;
  if (output.data.length !== plane) {
    throw new Error(`Unexpected matte output length ${output.data.length}`);
  }
  return alphaFromLogits(output.data, SUBJECT_MATTE_MODEL.logits);
}

export async function runMatte(
  ort: OrtModuleLike,
  session: OrtSessionLike,
  pixels: Uint8ClampedArray,
): Promise<Uint8Array> {
  const tensor = new ort.Tensor('float32', prepareInput(pixels), [1, 3, MATTE_SIZE, MATTE_SIZE]);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  return alphaFromModelOutput(outputs[session.outputNames[0]]);
}

/**
 * Pinned onnxruntime-web 1.31.1 WebGPU build. Fetched lazily in the worker on
 * first use (same moment as the weights), never at boot. A local /ort/ copy can
 * be swapped in by passing `ortUrl` (worker init message) if the host prefers
 * vendored assets.
 */
export const MATTE_ORT_URL =
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';

export function wasmPathsFor(ortUrl: string): string {
  const resolved = new URL(ortUrl, typeof location === 'undefined' ? 'http://localhost/' : location.href);
  resolved.search = '';
  resolved.hash = '';
  return resolved.href.replace(/[^/]*$/, '');
}

export async function importOrt(url = MATTE_ORT_URL): Promise<OrtModuleLike> {
  const module = (await import(/* @vite-ignore */ url)) as unknown as OrtModuleLike & {
    default?: OrtModuleLike;
  };
  const ort = (module.default ?? module) as OrtModuleLike;
  if (!ort?.InferenceSession) throw new Error('onnxruntime-web module did not load');
  ort.env.wasm.wasmPaths = wasmPathsFor(url);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;
  return ort;
}