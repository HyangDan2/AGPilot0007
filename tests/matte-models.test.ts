import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MATTE_GRID_SIZE,
  DEFAULT_MATTE_MODEL_ID,
  MATTE_MODEL_SPECS,
  findMatteModel,
  matteModelMegabytes,
  resolveMatteModel,
  selectRuntimeMatteModel,
} from '../src/engine/optical/matteModels';
import { MATTE_SIZE, SUBJECT_MATTE_MODEL } from '../src/engine/optical/subjectMatte';
import { alphaFromModelOutput } from '../src/engine/optical/matteInference';
import { cleanMatteAlpha } from '../src/engine/optical/matteCleanup';
import { refineMatteAlpha } from '../src/engine/optical/matteRefine';

describe('matte model registry (WO-HF-01.2)', () => {
  it('defaults the pipeline to the shipped 512 FP16 checkpoint', () => {
    expect(DEFAULT_MATTE_MODEL_ID).toBe(SUBJECT_MATTE_MODEL.id);
    expect(DEFAULT_MATTE_MODEL_ID).toBe('birefnet-lite-512-fp16');
    const spec = resolveMatteModel();
    expect(spec.id).toBe(DEFAULT_MATTE_MODEL_ID);
    expect(spec.inputSize).toBe(MATTE_SIZE);
    expect(spec.inputSize).toBe(512);
    expect(DEFAULT_MATTE_GRID_SIZE).toBe(512);
    expect(spec.output).toBe('logits');
    expect(spec.mean).toEqual(SUBJECT_MATTE_MODEL.mean);
    expect(spec.std).toEqual(SUBJECT_MATTE_MODEL.std);
    expect(spec.weights.bytes).toBe(98_451_949);
    expect(spec.weights.sha256).toBe(SUBJECT_MATTE_MODEL.sha256);
    expect(spec.weights.sameOrigin).toBe('models/birefnet-lite-512-fp16.onnx');
    expect(spec.weights.url).toContain('birefnet-lite-512-onnx');
    expect(spec.license.spdx).toBe('MIT');
    expect(spec.license.commercialUse).toBe(true);
    expect(matteModelMegabytes(spec)).toBe(94);
    // The measured 1024 exports stay selectable, but they are not the default.
    expect(resolveMatteModel('birefnet-lite-1024-fp32').inputSize).toBe(1024);
    expect(DEFAULT_MATTE_MODEL_ID).not.toBe('birefnet-lite-1024-fp32');
  });

  it('selects FP32 compatibility on adapters without shader-f16', () => {
    const fallback = selectRuntimeMatteModel(false);
    expect(fallback.inputSize).toBe(512);
    expect(fallback.weights.bytes).toBe(191_877_254);
    expect(fallback.weights.sameOrigin).toContain('fp32');
    expect(fallback.weights.sha256).toBe('1cb0fb360dadd15af77c639085d77a9df67db0c64315560c3de005f676345ac2');
    expect(selectRuntimeMatteModel(true).id).toBe(SUBJECT_MATTE_MODEL.id);
    expect(resolveMatteModel('u2netp-320-fp32-compat').output).toBe('probability');
  });

  it('still describes the shipped 512 checkpoint exactly as subjectMatte does, and keeps it selectable', () => {
    const spec = resolveMatteModel(SUBJECT_MATTE_MODEL.id);
    expect(spec.id).toBe(SUBJECT_MATTE_MODEL.id);
    expect(spec.inputSize).toBe(MATTE_SIZE);
    expect(spec.inputSize).toBe(SUBJECT_MATTE_MODEL.inputSize);
    expect(spec.output).toBe('logits');
    expect(spec.weights).toEqual({
      sameOrigin: SUBJECT_MATTE_MODEL.sameOrigin,
      url: SUBJECT_MATTE_MODEL.url,
      bytes: SUBJECT_MATTE_MODEL.bytes,
      sha256: SUBJECT_MATTE_MODEL.sha256,
      quantization: SUBJECT_MATTE_MODEL.quantization,
    });
    expect(spec.mean).toEqual(SUBJECT_MATTE_MODEL.mean);
    expect(spec.std).toEqual(SUBJECT_MATTE_MODEL.std);
    expect(spec.selectable).toBe(true);
    expect(spec.blockers).toEqual([]);
    expect(matteModelMegabytes(spec)).toBe(Math.round(SUBJECT_MATTE_MODEL.bytes / (1024 * 1024)));
  });

  it('keeps the model ids unique and every spec honest about selectability', () => {
    const ids = MATTE_MODEL_SPECS.map((spec) => spec.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of MATTE_MODEL_SPECS) {
      expect(spec.inputSize % 32).toBe(0);
      expect(spec.license.spdx.length).toBeGreaterThan(0);
      expect(spec.license.source).toContain('http');
      if (spec.selectable) {
        // A loadable spec must be pinned and carry no blocker.
        expect(spec.weights.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(spec.blockers).toEqual([]);
        expect(() => resolveMatteModel(spec.id)).not.toThrow();
      } else {
        expect(spec.blockers.length).toBeGreaterThan(0);
        expect(() => resolveMatteModel(spec.id)).toThrow(/not selectable/);
      }
    }
  });

  it('refuses to resolve a model that is registered but not cleared', () => {
    expect(findMatteModel('isnet-general-1024')?.license.commercialUse).toBe(true);
    expect(() => resolveMatteModel('isnet-general-1024')).toThrow(/not selectable/);
    expect(() => resolveMatteModel('rmbg-2.0-1024')).toThrow(/not selectable/);
    expect(() => resolveMatteModel('nope')).toThrow(/Unknown matte model/);
  });

  it('records the license verdict for the non-commercial candidate', () => {
    const rmbg = findMatteModel('rmbg-2.0-1024');
    expect(rmbg?.license.spdx).toBe('bria-rmbg-2.0');
    expect(rmbg?.license.commercialUse).toBe(false);
  });
});

describe('post-processing at the 1024 grid', () => {
  /** Bright disc on a flat backdrop: the shape both passes must preserve. */
  const disc = (size: number) => {
    const guide = new Uint8ClampedArray(size * size * 4);
    const alpha = new Uint8Array(size * size);
    const c = (size - 1) / 2;
    const radius = size * 0.3;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const index = y * size + x;
        const inside = Math.hypot(x - c, y - c) < radius;
        alpha[index] = inside ? 255 : 0;
        const offset = index * 4;
        guide[offset] = inside ? 230 : 20;
        guide[offset + 1] = inside ? 200 : 30;
        guide[offset + 2] = inside ? 180 : 90;
        guide[offset + 3] = 255;
      }
    }
    return { guide, alpha };
  };

  it('cleans a 1024 alpha without touching the confident subject', () => {
    const size = 1024;
    const { guide, alpha } = disc(size);
    const out = cleanMatteAlpha(alpha, guide, size);
    expect(out.length).toBe(size * size);
    expect(out[(size / 2) * size + size / 2]).toBe(255);
    expect(out[0]).toBe(0);
  });

  it('refines a 1024 low alpha onto a working-resolution guide', () => {
    const size = 1024;
    const work = 128;
    const { guide, alpha } = disc(size);
    const fullGuide = new Uint8ClampedArray(work * work * 4);
    for (let y = 0; y < work; y++) {
      for (let x = 0; x < work; x++) {
        const source = (Math.floor((y / work) * size) * size + Math.floor((x / work) * size)) * 4;
        const target = (y * work + x) * 4;
        fullGuide[target] = guide[source];
        fullGuide[target + 1] = guide[source + 1];
        fullGuide[target + 2] = guide[source + 2];
        fullGuide[target + 3] = 255;
      }
    }
    const refined = refineMatteAlpha({
      guide: fullGuide,
      width: work,
      height: work,
      lowGuide: guide,
      lowAlpha: alpha,
      lowSize: size,
    });
    expect(refined.length).toBe(work * work);
    expect(refined[work / 2 * work + work / 2]).toBe(255);
    expect(refined[0]).toBe(0);
  });
});

describe('alphaFromModelOutput size seam', () => {
  it('decodes a grid smaller than MATTE_SIZE when asked', () => {
    const size = 8;
    const data = new Float32Array(size * size);
    data[0] = 0; // sigmoid(0) = 0.5
    data[1] = -20; // sigmoid(-20) ≈ 0
    const alpha = alphaFromModelOutput({ data, dims: [1, 1, size, size] }, size);
    expect(alpha.length).toBe(size * size);
    expect(alpha[0]).toBe(128);
    expect(alpha[1]).toBe(0);
  });

  it('decodes a 1024 grid (a registered spec grid, not the default) and takes probability outputs as-is', () => {
    const size = 1024;
    const logits = new Float32Array(size * size);
    expect(alphaFromModelOutput({ data: logits, dims: [1, 1, size, size] }, size).length).toBe(
      size * size,
    );
    const probabilities = new Float32Array(size * size);
    probabilities.fill(0.25);
    const alpha = alphaFromModelOutput(
      { data: probabilities, dims: [1, 1, size, size] },
      size,
      'probability',
    );
    expect(alpha[0]).toBe(64);
  });

  it('still defaults to the 512 grid and rejects a mismatched length', () => {
    expect(() => alphaFromModelOutput({ data: new Float32Array(64), dims: [1, 1, 8, 8] })).toThrow(
      /Unexpected matte output length/,
    );
    const full = new Float32Array(MATTE_SIZE * MATTE_SIZE);
    expect(alphaFromModelOutput({ data: full, dims: [1, 1, MATTE_SIZE, MATTE_SIZE] }).length).toBe(
      MATTE_SIZE * MATTE_SIZE,
    );
  });
});
