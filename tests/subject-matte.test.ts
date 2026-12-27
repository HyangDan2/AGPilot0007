import { describe, expect, it } from 'vitest';
import type { BrushMask } from '../src/engine/contracts/masks';
import {
  MATTE_RETRY_CROPS,
  MATTE_SIZE,
  SUBJECT_MATTE_MODEL,
  isDegenerateMatte,
  matteCoverage,
  alphaFromLogits,
  composeMatteAlpha,
  matteEdgeStrength,
  sigmoid,
  softEdgeRatio,
  strokeCoverage,
} from '../src/engine/optical/subjectMatte';

const brush = (points: { x: number; y: number }[], radius = 0.1): BrushMask => ({
  id: 'matte-add',
  name: 'Add',
  enabled: true,
  blend: 'add',
  opacity: 1,
  inverted: false,
  kind: 'brush',
  strokes: [{ points, radius, hardness: 1, flow: 1 }],
});

describe('subject matte model metadata', () => {
  it('pins a license-compatible fp16 export with its verified hash and size', () => {
    expect(SUBJECT_MATTE_MODEL.license).toBe('MIT');
    expect(SUBJECT_MATTE_MODEL.quantization).toBe('fp16 weights, fp32 input/output');
    expect(SUBJECT_MATTE_MODEL.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(SUBJECT_MATTE_MODEL.bytes).toBe(98_451_949);
    expect(SUBJECT_MATTE_MODEL.inputSize).toBe(MATTE_SIZE);
    expect(SUBJECT_MATTE_MODEL.logits).toBe(true);
  });

  it('serves the verified bytes same-origin from a pinned revision', () => {
    expect(SUBJECT_MATTE_MODEL.sameOrigin).toBe('models/birefnet-lite-512-fp16.onnx');
    expect(SUBJECT_MATTE_MODEL.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(SUBJECT_MATTE_MODEL.url).toContain(SUBJECT_MATTE_MODEL.revision);
    expect(SUBJECT_MATTE_MODEL.url).not.toContain('/resolve/main/');
  });
});

describe('alphaFromLogits', () => {
  it('maps logits through a fixed sigmoid to 8-bit soft alpha', () => {
    expect(sigmoid(0)).toBe(0.5);
    const alpha = alphaFromLogits(new Float32Array([0, 40, -40, 2]));
    expect(alpha[0]).toBe(128);
    expect(alpha[1]).toBe(255);
    expect(alpha[2]).toBe(0);
    expect(alpha[3]).toBe(Math.round(sigmoid(2) * 255));
  });

  it('keeps intermediate probabilities soft, not binary', () => {
    const alpha = alphaFromLogits(new Float32Array([-2, -1, 0, 1, 2]));
    expect(alpha[0]).toBeLessThan(64);
    expect(alpha[2]).toBe(128);
    expect(alpha[4]).toBeGreaterThan(192);
    expect(alpha[2]).not.toBe(0);
    expect(alpha[2]).not.toBe(255);
  });

  it('is deterministic for identical input', () => {
    const input = new Float32Array(64);
    for (let index = 0; index < input.length; index++) input[index] = Math.sin(index) * 6;
    const first = alphaFromLogits(input);
    const second = alphaFromLogits(input);
    expect(Array.from(first)).toEqual(Array.from(second));
  });
});

describe('composeMatteAlpha', () => {
  it('clamps auto + added - erased into 0..255', () => {
    const base = Uint8Array.from([0, 100, 200, 255]);
    const add = Float32Array.from([0, 0.5, 0.5, 0.5]);
    const erase = Float32Array.from([0.5, 0, 0.5, 0]);
    expect(Array.from(composeMatteAlpha(base, add, erase))).toEqual([0, 228, 200, 255]);
  });

  it('treats a missing base as transparent', () => {
    const add = Float32Array.from([0.25, 1, 0]);
    expect(Array.from(composeMatteAlpha(null, add, null))).toEqual([64, 255, 0]);
  });

  it('allows manual paint-only mattes when auto segmentation was not run', () => {
    const add = Float32Array.from([0.5, 0.5]);
    const erase = Float32Array.from([0.25, 0.75]);
    expect(Array.from(composeMatteAlpha(null, add, erase))).toEqual([64, 0]);
  });
});

describe('strokeCoverage', () => {
  it('rasterizes brush strokes at matte resolution', () => {
    const coverage = strokeCoverage([brush([{ x: 0.5, y: 0.5 }], 0.2)]);
    expect(coverage).not.toBeNull();
    expect(coverage?.length).toBe(MATTE_SIZE * MATTE_SIZE);
    const center = coverage![256 * MATTE_SIZE + 256];
    const corner = coverage![0];
    expect(center).toBeGreaterThan(0.9);
    expect(corner).toBe(0);
  });

  it('returns null when no strokes are painted', () => {
    expect(strokeCoverage(null)).toBeNull();
    expect(strokeCoverage([])).toBeNull();
  });
});

describe('inspection metrics', () => {
  it('reports no edges on a constant alpha and edges on a step', () => {
    const flat = new Uint8Array(16 * 16).fill(128);
    expect(Math.max(...matteEdgeStrength(flat, 16))).toBe(0);
    const step = new Uint8Array(16 * 16);
    for (let y = 0; y < 16; y++) {
      for (let x = 8; x < 16; x++) step[y * 16 + x] = 255;
    }
    const edges = matteEdgeStrength(step, 16);
    expect(edges[8 * 16 + 7]).toBeGreaterThan(0.5);
    expect(edges[8 * 16 + 0]).toBe(0);
  });

  it('measures the soft (non-binary) share of the alpha', () => {
    const alpha = Uint8Array.from([0, 0, 255, 255, 128, 64, 192, 32]);
    expect(softEdgeRatio(alpha)).toBeCloseTo(4 / 8, 6);
    expect(softEdgeRatio(new Uint8Array(0))).toBe(0);
  });
});

describe('degenerate matte recovery plan', () => {
  it('treats an empty or near-empty alpha as degenerate', () => {
    expect(matteCoverage(new Uint8Array(4 * 4))).toBe(0);
    expect(isDegenerateMatte(new Uint8Array(4 * 4))).toBe(true);
    const sparse = new Uint8Array(100 * 100);
    sparse[0] = 255;
    expect(isDegenerateMatte(sparse)).toBe(true);
    const solid = new Uint8Array(100 * 100).fill(255);
    expect(matteCoverage(solid)).toBe(1);
    expect(isDegenerateMatte(solid)).toBe(false);
  });

  it('counts only subject coverage above the mid-point', () => {
    const alpha = Uint8Array.from([0, 127, 128, 255]);
    expect(matteCoverage(alpha)).toBeCloseTo(0.5, 6);
    expect(matteCoverage(alpha, 100)).toBeCloseTo(0.75, 6);
  });

  it('starts with a centred crop and covers the frame with offsets', () => {
    expect(MATTE_RETRY_CROPS.length).toBeGreaterThan(1);
    expect(MATTE_RETRY_CROPS[0]).toEqual({ cx: 0.5, cy: 0.5, size: 0.6 });
    const xs = MATTE_RETRY_CROPS.map((crop) => crop.cx);
    const ys = MATTE_RETRY_CROPS.map((crop) => crop.cy);
    expect(Math.min(...xs)).toBeLessThan(0.5);
    expect(Math.max(...xs)).toBeGreaterThan(0.5);
    expect(Math.min(...ys)).toBeLessThan(0.5);
    expect(Math.max(...ys)).toBeGreaterThan(0.5);
    for (const crop of MATTE_RETRY_CROPS) {
      // A crop smaller than ~1/3 of the frame would lose the subject's context.
      expect(crop.size).toBeGreaterThan(0.5);
      expect(crop.size).toBeLessThan(0.8);
    }
  });
});
