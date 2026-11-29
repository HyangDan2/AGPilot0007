import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MATTE_MODEL_ID,
  MATTE_MODEL_SPECS,
  findMatteModel,
  matteModelMegabytes,
  resolveMatteModel,
} from '../src/engine/optical/matteModels';
import { MATTE_SIZE, SUBJECT_MATTE_MODEL } from '../src/engine/optical/subjectMatte';
import { alphaFromModelOutput } from '../src/engine/optical/matteInference';

describe('matte model registry (WO-HF-01.2)', () => {
  it('describes the shipped checkpoint exactly as subjectMatte does', () => {
    expect(DEFAULT_MATTE_MODEL_ID).toBe(SUBJECT_MATTE_MODEL.id);
    const spec = resolveMatteModel();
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
    expect(spec.license.spdx).toBe('MIT');
    expect(spec.license.commercialUse).toBe(true);
    expect(matteModelMegabytes(spec)).toBe(Math.round(SUBJECT_MATTE_MODEL.bytes / (1024 * 1024)));
  });

  it('keeps the model ids unique and every candidate blocked with a reason', () => {
    const ids = MATTE_MODEL_SPECS.map((spec) => spec.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of MATTE_MODEL_SPECS) {
      expect(spec.inputSize % 32).toBe(0);
      expect(spec.license.spdx.length).toBeGreaterThan(0);
      expect(spec.license.source).toContain('http');
      if (spec.id !== DEFAULT_MATTE_MODEL_ID) {
        expect(spec.selectable).toBe(false);
        expect(spec.blockers.length).toBeGreaterThan(0);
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
