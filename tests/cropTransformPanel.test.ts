import { beforeEach, describe, expect, it } from 'vitest';
import {
  ASPECT_RATIO_PRESETS,
  computeCenteredCropForAspect,
} from '../src/components/geometry/CropTransformPanel';
import {
  IDENTITY_GEOMETRY,
  MAX_STRAIGHTEN_DEGREES,
  MIN_CROP_EDGE,
  type RotationQuarter,
} from '../src/engine/contracts/geometry';
import { useEditorStore } from '../src/stores/editorStore';

describe('ASPECT_RATIO_PRESETS', () => {
  it('exports the expected preset labels in order', () => {
    expect(ASPECT_RATIO_PRESETS.map((p) => p.label)).toEqual([
      'Original',
      'Free',
      '1:1',
      '4:5',
      '3:2',
      '4:3',
      '16:9',
    ]);
  });
});

describe('computeCenteredCropForAspect', () => {
  const expectCenteredPixelRatio = (
    w: number,
    h: number,
    targetRatio: number,
    crop: { x: number; y: number; width: number; height: number },
  ) => {
    expect(crop.x).toBeGreaterThanOrEqual(0);
    expect(crop.y).toBeGreaterThanOrEqual(0);
    expect(crop.x + crop.width).toBeLessThanOrEqual(1 + 1e-12);
    expect(crop.y + crop.height).toBeLessThanOrEqual(1 + 1e-12);
    expect(crop.x + crop.width / 2).toBeCloseTo(0.5, 10);
    expect(crop.y + crop.height / 2).toBeCloseTo(0.5, 10);
    const actualRatio = (crop.width * w) / (crop.height * h);
    expect(actualRatio).toBeCloseTo(targetRatio, 10);
  };

  it('crops a landscape 4:3 image to 1:1 centered horizontally', () => {
    const crop = computeCenteredCropForAspect(4000, 3000, 1);
    expect(crop.height).toBeCloseTo(1, 10);
    expect(crop.width).toBeCloseTo(0.75, 10);
    expect(crop.x).toBeCloseTo(0.125, 10);
    expect(crop.y).toBeCloseTo(0, 10);
    expectCenteredPixelRatio(4000, 3000, 1, crop);
  });

  it('crops a landscape 4:3 image to 16:9 centered vertically', () => {
    const crop = computeCenteredCropForAspect(4000, 3000, 16 / 9);
    expect(crop.width).toBeCloseTo(1, 10);
    expect(crop.height).toBeCloseTo(0.75, 10);
    expect(crop.x).toBeCloseTo(0, 10);
    expect(crop.y).toBeCloseTo(0.125, 10);
    expectCenteredPixelRatio(4000, 3000, 16 / 9, crop);
  });

  it('crops a portrait 3:4 image to 1:1, 4:5, and 3:2', () => {
    for (const ratio of [1, 4 / 5, 3 / 2]) {
      const crop = computeCenteredCropForAspect(3000, 4000, ratio);
      expectCenteredPixelRatio(3000, 4000, ratio, crop);
    }
  });

  it('returns full frame when image aspect already matches target ratio (square 1:1)', () => {
    const crop = computeCenteredCropForAspect(2000, 2000, 1);
    expect(crop).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it('handles swapped orientation ratios on landscape, portrait, and square images', () => {
    const cases: Array<[number, number, number]> = [
      [4000, 3000, 9 / 16],
      [4000, 3000, 5 / 4],
      [3000, 4000, 2 / 3],
      [2000, 2000, 16 / 9],
      [2000, 2000, 9 / 16],
    ];
    for (const [w, h, ratio] of cases) {
      const crop = computeCenteredCropForAspect(w, h, ratio);
      expectCenteredPixelRatio(w, h, ratio, crop);
    }
  });

  it('guards against invalid inputs and clamps extreme ratios to MIN_CROP_EDGE', () => {
    expect(computeCenteredCropForAspect(0, 1000, 1)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(computeCenteredCropForAspect(1000, -10, 1)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(computeCenteredCropForAspect(1000, 1000, Number.NaN)).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });

    const skinny = computeCenteredCropForAspect(1000, 1000, 1e-6);
    expect(skinny.width).toBeCloseTo(MIN_CROP_EDGE, 10);
    expect(skinny.x).toBeCloseTo((1 - MIN_CROP_EDGE) / 2, 10);
  });
});

describe('useEditorStore geometry updates', () => {
  beforeEach(() => {
    const baseHistory = useEditorStore.getState().history.slice(0, 1);
    useEditorStore.setState({
      geometry: IDENTITY_GEOMETRY,
      history: [{ ...baseHistory[0], geometry: IDENTITY_GEOMETRY }],
      historyIndex: 0,
      canUndo: false,
      canRedo: false,
    });
  });

  it('cycles 90° clockwise rotation 0 → 90 → 180 → 270 → 0 and supports undo/redo', () => {
    const expectedCW: RotationQuarter[] = [90, 180, 270, 0];
    for (const expected of expectedCW) {
      const cur = useEditorStore.getState().geometry;
      const next = ((cur.rotation + 90) % 360) as RotationQuarter;
      useEditorStore.getState().setGeometry({ ...cur, rotation: next }, true);
      expect(useEditorStore.getState().geometry.rotation).toBe(expected);
    }

    expect(useEditorStore.getState().canUndo).toBe(true);
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().geometry.rotation).toBe(270);
    useEditorStore.getState().redo();
    expect(useEditorStore.getState().geometry.rotation).toBe(0);
  });

  it('cycles 90° counter-clockwise rotation 0 → 270 → 180 → 90 → 0', () => {
    const expectedCCW: RotationQuarter[] = [270, 180, 90, 0];
    for (const expected of expectedCCW) {
      const cur = useEditorStore.getState().geometry;
      const next = ((cur.rotation + 270) % 360) as RotationQuarter;
      useEditorStore.getState().setGeometry({ ...cur, rotation: next }, true);
      expect(useEditorStore.getState().geometry.rotation).toBe(expected);
    }
  });

  it('toggles flipHorizontal and flipVertical independently', () => {
    const store = useEditorStore.getState();
    store.setGeometry({ ...store.geometry, flipHorizontal: true }, true);
    expect(useEditorStore.getState().geometry.flipHorizontal).toBe(true);
    expect(useEditorStore.getState().geometry.flipVertical).toBe(false);

    useEditorStore.getState().setGeometry(
      { ...useEditorStore.getState().geometry, flipVertical: true },
      true,
    );
    expect(useEditorStore.getState().geometry.flipHorizontal).toBe(true);
    expect(useEditorStore.getState().geometry.flipVertical).toBe(true);

    useEditorStore.getState().setGeometry(
      { ...useEditorStore.getState().geometry, flipHorizontal: false },
      true,
    );
    expect(useEditorStore.getState().geometry.flipHorizontal).toBe(false);
    expect(useEditorStore.getState().geometry.flipVertical).toBe(true);
  });

  it('clamps straighten to [-45, +45] and commits history only on commit=true', () => {
    // Live drag (commit = false) updates state without pushing undo entry
    useEditorStore.getState().setGeometry(
      { ...useEditorStore.getState().geometry, straighten: 12.4 },
      false,
    );
    expect(useEditorStore.getState().geometry.straighten).toBeCloseTo(12.4, 10);
    expect(useEditorStore.getState().canUndo).toBe(false);

    // Commit pushes one entry
    useEditorStore.getState().setGeometry(useEditorStore.getState().geometry, true);
    expect(useEditorStore.getState().canUndo).toBe(true);

    // Clamping upper and lower bounds
    useEditorStore.getState().setGeometry(
      { ...useEditorStore.getState().geometry, straighten: 99 },
      true,
    );
    expect(useEditorStore.getState().geometry.straighten).toBe(MAX_STRAIGHTEN_DEGREES);

    useEditorStore.getState().setGeometry(
      { ...useEditorStore.getState().geometry, straighten: -120 },
      true,
    );
    expect(useEditorStore.getState().geometry.straighten).toBe(-MAX_STRAIGHTEN_DEGREES);
  });

  it('resets crop and transform back to IDENTITY_GEOMETRY and records undo history', () => {
    const crop = computeCenteredCropForAspect(4000, 3000, 1);
    useEditorStore.getState().setGeometry(
      {
        rotation: 90,
        straighten: -7.5,
        flipHorizontal: true,
        flipVertical: true,
        crop,
      },
      true,
    );
    expect(useEditorStore.getState().geometry.rotation).toBe(90);
    expect(useEditorStore.getState().geometry.crop).not.toBeNull();

    useEditorStore.getState().resetGeometry();
    expect(useEditorStore.getState().geometry).toEqual(IDENTITY_GEOMETRY);

    useEditorStore.getState().undo();
    expect(useEditorStore.getState().geometry.rotation).toBe(90);
    expect(useEditorStore.getState().geometry.straighten).toBeCloseTo(-7.5, 10);
    expect(useEditorStore.getState().geometry.flipHorizontal).toBe(true);
    expect(useEditorStore.getState().geometry.flipVertical).toBe(true);
    expect(useEditorStore.getState().geometry.crop).toEqual(crop);
  });
});
