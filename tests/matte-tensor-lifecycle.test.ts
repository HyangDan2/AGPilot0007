import { describe, expect, it } from 'vitest';
import { runMatte, type OrtModuleLike, type OrtSessionLike, type OrtTensorLike } from '../src/engine/optical/matteInference';

/**
 * P0 iOS crash hotfix — item 3: every ONNX tensor created for a matte run is
 * released, on success and on failure. onnxruntime-web keeps tensors in
 * GPU/WASM allocations until `dispose()`, and iOS WebKit kills the tab instead
 * of throwing once that memory runs out.
 */

function fakeOrt() {
  const disposed: string[] = [];
  const created: string[] = [];
  const ort: OrtModuleLike = {
    env: { wasm: { wasmPaths: '', numThreads: 1, simd: true } },
    Tensor: class {
      readonly data: Float32Array;
      readonly dims: readonly number[];
      constructor(_type: 'float32', data: Float32Array, dims: readonly number[]) {
        this.data = data;
        this.dims = dims;
        created.push('input');
      }
      dispose() {
        disposed.push('input');
      }
    } as unknown as OrtModuleLike['Tensor'],
    InferenceSession: {
      create: async () => {
        throw new Error('not used');
      },
    },
  };
  const output: OrtTensorLike = {
    data: new Float32Array(512 * 512).fill(-4),
    dims: [1, 1, 512, 512],
    dispose: () => disposed.push('output'),
  };
  const session: OrtSessionLike = {
    inputNames: ['input'],
    outputNames: ['output'],
    run: async () => ({ output }),
  };
  return { ort, session, disposed, created, output };
}

const pixels = (size: number) => new Uint8ClampedArray(size * size * 4);

describe('runMatte tensor lifecycle', () => {
  it('disposes the input and output tensors after a successful run', async () => {
    const { ort, session, disposed } = fakeOrt();
    const alpha = await runMatte(ort, session, pixels(512));
    expect(alpha.length).toBe(512 * 512);
    expect(disposed).toEqual(['output', 'input']);
  });

  it('disposes the input tensor when the session throws', async () => {
    const { ort, disposed } = fakeOrt();
    const session: OrtSessionLike = {
      inputNames: ['input'],
      outputNames: ['output'],
      run: async () => {
        throw new Error('WebGPU device lost');
      },
    };
    await expect(runMatte(ort, session, pixels(512))).rejects.toThrow(/device lost/);
    expect(disposed).toEqual(['input']);
  });

  it('tolerates an ORT build whose tensors have no dispose', async () => {
    const ort: OrtModuleLike = {
      env: { wasm: { wasmPaths: '', numThreads: 1, simd: true } },
      Tensor: class {
        readonly data: Float32Array;
        readonly dims: readonly number[];
        constructor(_type: 'float32', data: Float32Array, dims: readonly number[]) {
          this.data = data;
          this.dims = dims;
        }
      } as unknown as OrtModuleLike['Tensor'],
      InferenceSession: { create: async () => { throw new Error('not used'); } },
    };
    const session: OrtSessionLike = {
      inputNames: ['input'],
      outputNames: ['output'],
      run: async () => ({ output: { data: new Float32Array(512 * 512), dims: [1, 1, 512, 512] } }),
    };
    await expect(runMatte(ort, session, pixels(512))).resolves.toBeInstanceOf(Uint8Array);
  });
});
