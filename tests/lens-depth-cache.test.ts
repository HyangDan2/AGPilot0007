/**
 * WO-HF-05 · FIX-01 — Lens Blur closure.
 *
 * The GPU depth texture used to be keyed on `plan.alpha?.data ?? plan.depth`.
 * Both modes carry the same matte, so switching Subject ↔ Depth on a photo with
 * a matte kept the other mode's texture: the picture no longer matched the mode
 * chip. These tests pin the upload identity, and that each mode's own edits stay
 * in its own plan (mode isolation) while preview and export agree.
 */
import { describe, expect, it } from 'vitest';
import type { LensBlurState } from '../src/engine/contracts/lensBlur';
import { planLensStage } from '../src/engine/optical/lensPlan';
import type { DepthField } from '../src/engine/optical/depthInference';
import {
  lensDepthUploadKey,
  shouldUploadLensDepth,
  type LensDepthUploadState,
} from '../src/components/optical/lensStageCache';

const SIZE = { width: 128, height: 96 };
const CAPABILITY = { maxTextureSize: 8192 };

const state = (extra: Partial<LensBlurState> = {}): LensBlurState =>
  ({
    enabled: true,
    aperture: 1.8,
    bladeCount: 6,
    rotationDeg: 0,
    quality: 'preview',
    highlightBoost: 0,
    depthMask: null,
    subjectMask: null,
    edgeFeather: 0.5,
    haloSuppression: 1,
    blurAmount: 1,
    focusPlane: 0.2,
    focusRange: 0.2,
    matteAdd: null,
    matteErase: null,
    blurMode: 'subject',
    depthFocus: null,
    depthFocusRange: null,
    ...extra,
  }) as LensBlurState;

function alpha(): { width: number; height: number; data: Uint8Array } {
  const width = 64;
  const height = 48;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = x < width / 2 ? 255 : 0;
  }
  return { width, height, data };
}

function depthField(): DepthField {
  const width = 96;
  const height = 72;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data[y * width + x] = x / width;
  }
  return { width, height, data };
}

const matte = alpha();
const subjectPlan = (extra: Partial<LensBlurState> = {}, useMatte = matte) =>
  planLensStage(state(extra), SIZE, CAPABILITY, useMatte).plan!;
const depthPlan = (extra: Partial<LensBlurState> = {}) =>
  planLensStage(state({ blurMode: 'depth', ...extra }), SIZE, CAPABILITY, matte, {
    depth: depthField(),
  }).plan!;

const emptyUpload = (): LensDepthUploadState => ({ key: '', plan: null, alpha: null });

describe('lens depth texture identity (FIX-01)', () => {
  it('re-uploads when only the blur mode changed', () => {
    const subject = subjectPlan();
    const depth = depthPlan();
    expect(subject.depthMode).toBeUndefined();
    expect(depth.depthMode).toBe('depth');
    expect(lensDepthUploadKey(subject)).not.toBe(lensDepthUploadKey(depth));

    // Subject → Depth on the same matte and size must upload.
    const afterSubject: LensDepthUploadState = {
      key: lensDepthUploadKey(subject),
      plan: subject,
      alpha: subject.alpha!.data,
    };
    expect(shouldUploadLensDepth(afterSubject, depth)).toBe(true);
    // Depth → Subject is the same class of change.
    const afterDepth: LensDepthUploadState = {
      key: lensDepthUploadKey(depth),
      plan: depth,
      alpha: depth.alpha!.data,
    };
    expect(shouldUploadLensDepth(afterDepth, subject)).toBe(true);
  });

  it('keeps the subject texture across a slider replan with the same matte', () => {
    const first = subjectPlan({ aperture: 1.8 });
    const second = subjectPlan({ aperture: 2.2 });
    const uploaded: LensDepthUploadState = {
      key: lensDepthUploadKey(first),
      plan: first,
      alpha: first.alpha!.data,
    };
    // Aperture changes CoC taps, not the subject depth field: no canvas-sized
    // R32F re-upload per pointer event.
    expect(shouldUploadLensDepth(uploaded, second)).toBe(false);
    // A refined matte is new content.
    const refined = alpha();
    for (let index = 0; index < refined.data.length; index++) {
      refined.data[index] = refined.data[index] > 0 ? 0 : 255;
    }
    const withNewMatte = subjectPlan({}, refined);
    expect(shouldUploadLensDepth(uploaded, withNewMatte)).toBe(true);
  });

  it('re-uploads every depth-mode plan (the CoC field is the plan)', () => {
    const first = depthPlan();
    const second = depthPlan({ aperture: 4 });
    const uploaded: LensDepthUploadState = {
      key: lensDepthUploadKey(first),
      plan: first,
      alpha: first.alpha!.data,
    };
    expect(shouldUploadLensDepth(uploaded, second)).toBe(true);
    expect(shouldUploadLensDepth(emptyUpload(), first)).toBe(true);
  });
});

describe('lens mode isolation (FIX-01)', () => {
  it('ignores the depth-mode focus point in subject mode', () => {
    const plain = subjectPlan();
    const withDepthEdits = subjectPlan({ depthFocus: 0.9, depthFocusRange: 0.5 });
    expect(Array.from(withDepthEdits.depth!)).toEqual(Array.from(plain.depth!));
    expect(withDepthEdits.focusPlane).toBeCloseTo(plain.focusPlane, 6);
  });

  it('ignores the subject-mode focus band in depth mode', () => {
    const plain = depthPlan();
    const withSubjectEdits = depthPlan({ focusPlane: 0.95, focusRange: 0.4, edgeFeather: 0.1 });
    expect(Array.from(withSubjectEdits.depth!)).toEqual(Array.from(plain.depth!));
    expect(withSubjectEdits.focusPlane).toBeCloseTo(plain.focusPlane, 6);
  });

  it('keeps both edit sets intact when switching modes', () => {
    const modeState = { depthFocus: 0.3, depthFocusRange: 0.2, focusPlane: 0.7 };
    const subject = subjectPlan(modeState);
    const depth = depthPlan(modeState);
    // The subject plan still reads the subject band, the depth plan the point.
    expect(subject.focusPlane).not.toBe(depth.focusPlane);
    expect(depth.depthMode).toBe('depth');
  });
});

describe('preview / export parity (FIX-01)', () => {
  it('computes the same depth field for a preview-sized and export-sized plan', () => {
    const preview = subjectPlan({ quality: 'preview' });
    const exported = subjectPlan({ quality: 'export' });
    // Preview gathers at half resolution; the export at full resolution. The
    // field describes the same matte, sampled on their own grids.
    expect(exported.width).toBe(SIZE.width);
    expect(preview.width).toBe(SIZE.width / 2);
    const at = (plan: NonNullable<ReturnType<typeof subjectPlan>>, u: number) =>
      plan.depth![Math.floor(plan.height / 2) * plan.width + Math.floor(u * (plan.width - 1))];
    expect(at(preview, 0.2)).toBeCloseTo(at(exported, 0.2), 2);
    expect(at(preview, 0.8)).toBeCloseTo(at(exported, 0.8), 2);
  });

  it('produces the same hybrid focus plane and mode at preview and export quality', () => {
    const preview = planLensStage(state({ blurMode: 'depth' }), SIZE, CAPABILITY, alpha(), {
      depth: depthField(),
    });
    const exported = planLensStage(state({ blurMode: 'depth', quality: 'export' }), SIZE, CAPABILITY, alpha(), {
      depth: depthField(),
    });
    expect(preview.hybrid!.focus.depth).toBeCloseTo(exported.hybrid!.focus.depth, 6);
    expect(preview.plan!.depthMode).toBe('depth');
    expect(exported.plan!.depthMode).toBe('depth');
  });
});
