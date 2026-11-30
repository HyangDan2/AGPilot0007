import { describe, expect, it } from 'vitest';
import {
  MATTE_ORT_PATH,
  alphaFromModelOutput,
  prepareInput,
  wasmPathsFor,
  type OrtTensorLike,
} from '../src/engine/optical/matteInference';
import { MATTE_SIZE, SUBJECT_MATTE_MODEL } from '../src/engine/optical/subjectMatte';

describe('vendored onnxruntime-web assets', () => {
  it('imports a pinned same-origin build, never a CDN', () => {
    expect(MATTE_ORT_PATH).toBe('ort/1.31.1/ort.webgpu.min.mjs');
    expect(MATTE_ORT_PATH).not.toMatch(/^https?:/);
  });

  it('resolves the wasm directory next to the module URL', () => {
    expect(wasmPathsFor('https://example.test/app/ort/1.31.1/ort.webgpu.min.mjs')).toBe(
      'https://example.test/app/ort/1.31.1/',
    );
    expect(wasmPathsFor('http://localhost:5273/ort/1.31.1/ort.webgpu.min.mjs?x=1#y')).toBe(
      'http://localhost:5273/ort/1.31.1/',
    );
  });
});

describe('prepareInput', () => {
  it('writes ImageNet-normalized NCHW planes from RGBA pixels', () => {
    const size = 1;
    const pixels = Uint8ClampedArray.from([255, 0, 128, 255]);
    const input = prepareInput(pixels, size);
    expect(input.length).toBe(3);
    expect(input[0]).toBeCloseTo((1 - SUBJECT_MATTE_MODEL.mean[0]) / SUBJECT_MATTE_MODEL.std[0], 5);
    expect(input[1]).toBeCloseTo((0 - SUBJECT_MATTE_MODEL.mean[1]) / SUBJECT_MATTE_MODEL.std[1], 5);
    expect(input[2]).toBeCloseTo((128 / 255 - SUBJECT_MATTE_MODEL.mean[2]) / SUBJECT_MATTE_MODEL.std[2], 5);
  });

  it('rejects a mismatched pixel buffer', () => {
    expect(() => prepareInput(new Uint8ClampedArray(4), 2)).toThrow(/Expected 16 RGBA bytes/);
  });
});

describe('alphaFromModelOutput', () => {
  const tensor = (fill: (index: number) => number): OrtTensorLike => {
    const data = new Float32Array(MATTE_SIZE * MATTE_SIZE);
    for (let index = 0; index < data.length; index++) data[index] = fill(index);
    return { data, dims: [1, 1, MATTE_SIZE, MATTE_SIZE] };
  };

  it('turns logits into a soft 8-bit matte', () => {
    const alpha = alphaFromModelOutput(tensor(() => 0));
    expect(alpha[0]).toBe(128);
    const saturated = alphaFromModelOutput(tensor((index) => (index % 2 === 0 ? 30 : -30)));
    expect(saturated[0]).toBe(255);
    expect(saturated[1]).toBe(0);
  });

  it('rejects outputs that do not match the matte resolution', () => {
    expect(() => alphaFromModelOutput({ data: new Float32Array(4), dims: [1, 1, 2, 2] })).toThrow(
      /Unexpected matte output length/,
    );
  });

  it('is deterministic for identical outputs', () => {
    const source = tensor((index) => Math.sin(index * 0.001) * 8);
    expect(Array.from(alphaFromModelOutput(source))).toEqual(Array.from(alphaFromModelOutput(source)));
  });
});