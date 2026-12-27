import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEPTH_MODEL_ID,
  DEPTH_MODEL_SPECS,
  depthInputSizeFor,
  depthModelIdForTier,
  depthModelMegabytes,
  depthQualityTierOf,
  findDepthModel,
  resolveDepthModel,
  snapDepthGrid,
} from '../src/engine/optical/depthModels';

/**
 * WO-HF-02 · WO-03 — the depth registry is the only place that answers "which
 * depth model may this build load". These checks pin the decisions WO-02 made
 * and the invariants the worker relies on (grid multiple of 14, sha256 pinned,
 * commercial licence, one default).
 */
describe('depth model registry', () => {
  it('ships exactly the approved family: Depth Anything V2 Small, two tiers', () => {
    expect(DEPTH_MODEL_SPECS.map((spec) => spec.id)).toEqual([
      'depth-anything-v2-small-q4f16',
      'depth-anything-v2-small-fp16',
    ]);
    expect(DEFAULT_DEPTH_MODEL_ID).toBe('depth-anything-v2-small-q4f16');
    expect(resolveDepthModel().weights.bytes).toBe(19_126_267);
    expect(resolveDepthModel(depthModelIdForTier('quality')).weights.bytes).toBe(49_642_442);
  });

  it('pins licence and integrity for every selectable spec', () => {
    for (const spec of DEPTH_MODEL_SPECS) {
      expect(spec.license.spdx).toBe('Apache-2.0');
      expect(spec.license.commercialUse).toBe(true);
      expect(spec.weights.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(spec.weights.bytes).toBeGreaterThan(0);
      expect(spec.output).toBe('inverse-depth');
      expect(spec.gridMultiple).toBe(14);
    }
  });

  it('maps tiers both ways and rejects unknown or unpinned ids', () => {
    expect(depthQualityTierOf('depth-anything-v2-small-fp16')).toBe('quality');
    expect(depthQualityTierOf('depth-anything-v2-small-q4f16')).toBe('default');
    expect(depthModelIdForTier('quality')).toBe('depth-anything-v2-small-fp16');
    expect(depthModelIdForTier('default')).toBe(DEFAULT_DEPTH_MODEL_ID);
    expect(findDepthModel('nope')).toBeNull();
    expect(() => resolveDepthModel('nope')).toThrow(/Unknown depth model/);
  });

  it('snaps the device grid to the ViT patch multiple', () => {
    const spec = resolveDepthModel();
    expect(depthInputSizeFor(spec, { mobile: false })).toBe(392);
    expect(depthInputSizeFor(spec, { mobile: true })).toBe(336);
    expect(snapDepthGrid(336, 14)).toBe(336);
    expect(snapDepthGrid(337, 14)).toBe(350);
    expect(snapDepthGrid(1, 14)).toBe(14);
    expect(depthInputSizeFor(spec, {}) % 14).toBe(0);
  });

  it('rounds the download size for UI copy', () => {
    expect(depthModelMegabytes(resolveDepthModel())).toBe(18);
    expect(depthModelMegabytes(resolveDepthModel(depthModelIdForTier('quality')))).toBe(47);
  });
});
