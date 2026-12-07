import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useEditorStore as store } from '../src/stores/editorStore';
import { validateRecipeJSON } from '../src/stores/recipeStore';
import { normalizeGuidedUpright, type GuideLine } from '../src/engine/contracts/guidedUpright';
import { IDENTITY_GEOMETRY } from '../src/engine/contracts/geometry';
import { planGuidedUpright } from '../src/engine/geometry/guidedUprightPlan';
import {
  frameProjection,
  projectAlphaToFrame,
  projectDepthToFrame,
  resetFrameProjectionCache,
} from '../src/engine/geometry/frameProjection';
import { createPerspectiveTransform } from '../src/engine/optical/transform';
import { applyOpticalHomography } from '../src/engine/contracts/optical';
import { invertMat3 } from '../src/engine/geometry/guidedUpright';
import { GuidedUprightPanel } from '../src/components/geometry/GuidedUprightPanel';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ASPECT = 3 / 2;
const guides: GuideLine[] = [
  { a: { x: 0.3, y: 0.15 }, b: { x: 0.36, y: 0.9 } },
  { a: { x: 0.72, y: 0.12 }, b: { x: 0.745, y: 0.88 } },
];

/** A decoded-image stand-in: only the fields the guided code reads. */
function photo(width = 3000, height = 2000) {
  return {
    name: 'keystone.jpg',
    previewWidth: 1600,
    previewHeight: 1067,
    originalWidth: width,
    originalHeight: height,
    previewCanvas: document.createElement('canvas'),
    sourceUrl: 'blob:guided',
    captureDate: '',
  } as any;
}

function applyGuides(lines: GuideLine[] = guides) {
  const state = store.getState();
  const solved = planGuidedUpright({
    state: { ...state.guidedUpright, guides: lines },
    sourceAspect: ASPECT,
  });
  if (!solved.ok) throw new Error(solved.reason);
  state.applyGuidedUpright({
    state: { ...state.guidedUpright, guides: lines },
    optical: solved.plan.optical,
    crop: solved.plan.crop,
  });
}

describe('Guided Upright store integration', () => {
  beforeEach(() => {
    resetFrameProjectionCache();
    store.setState(store.getInitialState(), true);
    store.getState().setImage(photo());
  });

  it('applies the guides, the matrix and the crop as one undo step', () => {
    expect(store.getState().optical).toBeNull();
    expect(store.getState().geometry.crop).toBeNull();

    applyGuides();

    const applied = store.getState();
    expect(applied.optical).not.toBeNull();
    expect(applied.geometry.crop).not.toBeNull();
    expect(applied.guidedUpright.guides).toHaveLength(2);
    expect(applied.canUndo).toBe(true);

    store.getState().undo();

    const undone = store.getState();
    expect(undone.optical).toBeNull();
    expect(undone.geometry.crop).toBeNull();
    expect(undone.guidedUpright.guides).toHaveLength(0);

    store.getState().redo();
    expect(store.getState().optical).not.toBeNull();
    expect(store.getState().guidedUpright.guides).toHaveLength(2);
  });

  it('keeps a live preview out of the undo stack when asked', () => {
    const state = store.getState();
    const historyLength = state.history.length;
    state.applyGuidedUpright({
      state: { ...state.guidedUpright, guides },
      optical: createPerspectiveTransform(0.3, 0.1),
      crop: null,
      commit: false,
    });
    expect(store.getState().optical).not.toBeNull();
    expect(store.getState().history.length).toBe(historyLength);
  });

  it('reset removes guides, matrix and crop together', () => {
    applyGuides();
    store.getState().resetGuidedUpright();
    const reset = store.getState();
    expect(reset.optical).toBeNull();
    expect(reset.geometry.crop).toBeNull();
    expect(reset.guidedUpright.guides).toHaveLength(0);
    // Reset is itself undoable.
    reset.undo();
    expect(store.getState().optical).not.toBeNull();
  });

  it('starts a new photo with no guides and keeps the crop policy', () => {
    applyGuides();
    store.getState().setGuidedUpright({ keepAspect: false }, false);
    store.getState().setImage(photo(2000, 3000));
    const next = store.getState();
    expect(next.guidedUpright.guides).toHaveLength(0);
    expect(next.guidedUpright.keepAspect).toBe(false);
    expect(next.optical).toBeNull();
  });

  it('writes guide lines as recipe v11 and restores them on apply', async () => {
    applyGuides();
    const saved = await store.getState().saveCurrentAsRecipe('Upright');
    expect(saved.schemaVersion).toBe(11);
    expect(saved.guidedUpright?.guides).toHaveLength(2);
    expect(saved.optical).toBeDefined();
    expect(saved.geometry?.crop).not.toBeNull();

    const parsed = validateRecipeJSON(JSON.stringify(saved));
    expect(parsed.schemaVersion).toBe(11);
    expect(parsed.guidedUpright?.mode).toBe('vertical');

    store.getState().resetGuidedUpright();
    expect(store.getState().guidedUpright.guides).toHaveLength(0);

    store.getState().applyRecipe(parsed);
    expect(store.getState().guidedUpright.guides).toHaveLength(2);
    expect(store.getState().optical).not.toBeNull();
  });

  it('stays on the older schema when no guide lines were drawn', async () => {
    const saved = await store.getState().saveCurrentAsRecipe('No guides');
    expect(saved.schemaVersion).toBeLessThan(11);
    expect(saved.guidedUpright).toBeUndefined();
  });

  it('rejects a v11 record whose guides are malformed', () => {
    expect(() =>
      validateRecipeJSON(
        JSON.stringify({
          name: 'bad',
          baseFilmId: 'FS-001',
          profileVersion: '1.0.0',
          adjustments: {},
          createdAt: 1,
          updatedAt: 1,
          schemaVersion: 11,
          geometry: IDENTITY_GEOMETRY,
          guidedUpright: { mode: 'vertical', guides: [{ a: { x: 0.1, y: 0.1 }, b: { x: 0.1, y: 0.1 } }] },
        }),
      ),
    ).toThrow(/guided upright/i);
  });
});

describe('FIX-03 — guided upright edit transaction', () => {
  beforeEach(() => {
    resetFrameProjectionCache();
    store.setState(store.getInitialState(), true);
    store.getState().setImage(photo());
  });

  /** Solves and applies through the same path the panel and overlay use. */
  function draft(lines: GuideLine[], commit = true) {
    const state = store.getState();
    const solved = planGuidedUpright({
      state: { ...state.guidedUpright, guides: lines },
      sourceAspect: ASPECT,
    });
    if (!solved.ok) throw new Error(solved.reason);
    store.getState().applyGuidedUpright({
      state: { ...state.guidedUpright, guides: lines },
      optical: solved.plan.optical,
      crop: solved.plan.crop,
      commit,
    });
  }

  const secondGuide: GuideLine[] = [
    guides[0],
    { a: { x: 0.7, y: 0.1 }, b: { x: 0.755, y: 0.9 } },
  ];

  it('keeps every draft out of the undo stack until Apply, then writes one entry', () => {
    const before = store.getState();
    const historyLength = before.history.length;

    before.beginGuidedUprightSession();
    expect(store.getState().guidedUprightSession).not.toBeNull();
    expect(store.getState().guidedUpright.active).toBe(true);

    // Two guides drawn, the axis switched, both re-solved: all of it draft.
    store.getState().setGuidedUpright({ guides: [guides[0]] }, true);
    draft(guides);
    store.getState().setGuidedUpright({ mode: 'horizontal' }, true);
    store.getState().setGuidedUpright({ mode: 'vertical' }, true);
    draft(secondGuide);

    const drafting = store.getState();
    expect(drafting.optical).not.toBeNull();
    expect(drafting.geometry.crop).not.toBeNull();
    expect(drafting.history.length, 'drafts never add history').toBe(historyLength);
    expect(drafting.historyIndex).toBe(before.historyIndex);

    store.getState().commitGuidedUprightSession();
    const applied = store.getState();
    expect(applied.guidedUprightSession).toBeNull();
    expect(applied.guidedUpright.active).toBe(false);
    expect(applied.history.length).toBe(historyLength + 1);
    expect(applied.guidedUpright.guides[1].b.x).toBeCloseTo(secondGuide[1].b.x, 6);
    expect(applied.optical).not.toBeNull();

    // One Undo takes guides, matrix and crop back together; Redo puts them back.
    store.getState().undo();
    expect(store.getState().guidedUpright.guides).toHaveLength(0);
    expect(store.getState().optical).toBeNull();
    expect(store.getState().geometry.crop).toBeNull();
    expect(store.getState().historyIndex).toBe(historyLength - 1);

    store.getState().redo();
    expect(store.getState().guidedUpright.guides[1].b.x).toBeCloseTo(secondGuide[1].b.x, 6);
    expect(store.getState().optical).not.toBeNull();
    expect(store.getState().geometry.crop).not.toBeNull();
  });

  it('Cancel restores the entry state and the history exactly', () => {
    draft(guides);
    store.getState().undo(); // start from an untouched frame with a redo available
    const entry = store.getState();
    const entryHistory = entry.history;
    const entryIndex = entry.historyIndex;
    const entryCanRedo = entry.canRedo;
    expect(entryCanRedo).toBe(true);

    entry.beginGuidedUprightSession();
    store.getState().setGuidedUpright({ guides: secondGuide }, false);
    draft(secondGuide);
    store.getState().setGuidedUpright({ constrainCrop: false }, true);
    draft(secondGuide);
    expect(store.getState().optical).not.toBeNull();

    store.getState().cancelGuidedUprightSession();
    const cancelled = store.getState();
    expect(cancelled.guidedUprightSession).toBeNull();
    expect(cancelled.guidedUpright.active).toBe(false);
    expect(cancelled.guidedUpright.guides).toHaveLength(0);
    expect(cancelled.optical).toBeNull();
    expect(cancelled.geometry.crop).toBeNull();
    expect(cancelled.history, 'the history array is the entry one').toBe(entryHistory);
    expect(cancelled.historyIndex).toBe(entryIndex);
    expect(cancelled.canRedo).toBe(true);

    // And the redo that was pending before the tool opened still works.
    store.getState().redo();
    expect(store.getState().optical).not.toBeNull();
  });

  it('commits nothing when the tool opened and closed without a change', () => {
    const before = store.getState();
    const historyLength = before.history.length;
    before.beginGuidedUprightSession();
    store.getState().commitGuidedUprightSession();
    const after = store.getState();
    expect(after.history.length).toBe(historyLength);
    expect(after.guidedUpright.active).toBe(false);
    expect(after.canUndo).toBe(false);
  });

  it('keeps Reset inside the session as a draft and lets Cancel bring it back', () => {
    draft(guides);
    const committed = store.getState();
    const historyLength = committed.history.length;

    committed.beginGuidedUprightSession();
    store.getState().resetGuidedUpright();
    const reset = store.getState();
    expect(reset.optical).toBeNull();
    expect(reset.guidedUpright.guides).toHaveLength(0);
    expect(reset.history.length, 'Reset is draft-only inside a session').toBe(historyLength);

    store.getState().cancelGuidedUprightSession();
    const cancelled = store.getState();
    expect(cancelled.guidedUpright.guides).toHaveLength(2);
    expect(cancelled.optical).not.toBeNull();
    expect(cancelled.history.length).toBe(historyLength);
  });

  it('blocks Undo/Redo while the session owns the history', () => {
    draft(guides);
    const historyLength = store.getState().history.length;
    store.getState().beginGuidedUprightSession();
    store.getState().undo();
    expect(store.getState().optical).not.toBeNull();
    expect(store.getState().history.length).toBe(historyLength);
    store.getState().commitGuidedUprightSession();
  });

  it('a guide drawn with swapped endpoints stores one identical correction', () => {
    draft(guides);
    const forward = store.getState().optical?.homography;
    const entry = store.getState();
    entry.beginGuidedUprightSession();
    draft([{ a: guides[0].b, b: guides[0].a }, { a: guides[1].b, b: guides[1].a }]);
    store.getState().commitGuidedUprightSession();
    expect(store.getState().optical?.homography).toEqual(forward);
  });
});

describe('frameProjection — AI metadata follows the warp (case D)', () => {
  beforeEach(() => {
    resetFrameProjectionCache();
  });

  it('is null for an unwarped photo, so the byte-equal path is untouched', () => {
    expect(frameProjection(IDENTITY_GEOMETRY, null, ASPECT)).toBeNull();
    expect(frameProjection(null, undefined, ASPECT)).toBeNull();
  });

  it('moves a subject blob with the pixels it belongs to', () => {
    const optical = createPerspectiveTransform(0.9, 0);
    const projection = frameProjection(IDENTITY_GEOMETRY, optical, ASPECT);
    expect(projection).not.toBeNull();

    // Matte with a subject disc on the left half of the source.
    const width = 64;
    const height = 64;
    const data = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const inside = Math.hypot(x / width - 0.35, y / height - 0.5) < 0.18;
        data[y * width + x] = inside ? 255 : 0;
      }
    }
    const projected = projectAlphaToFrame({ width, height, data }, projection)!;
    expect(projected).not.toBeNull();

    // Every deep-interior subject point of the source is still inside the
    // subject of the corrected frame: the matte moved with the pixels.
    const inverse = invertMat3(optical.homography)!;
    let checked = 0;
    for (let angle = 0; angle < 8; angle++) {
      for (const radius of [0, 0.06, 0.12]) {
        const source = {
          x: 0.35 + Math.cos((angle / 8) * Math.PI * 2) * radius,
          y: 0.5 + Math.sin((angle / 8) * Math.PI * 2) * radius,
        };
        const output = applyOpticalHomography(inverse, source);
        if (output.x < 0 || output.x > 1 || output.y < 0 || output.y > 1) continue;
        const px = Math.min(width - 1, Math.max(0, Math.floor(output.x * width)));
        const py = Math.min(height - 1, Math.max(0, Math.floor(output.y * height)));
        expect(projected.data[py * width + px]).toBeGreaterThan(200);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10);
    // And the projection is not the identity: the blob really did move.
    expect(projected.data).not.toEqual(data);
  });

  it('returns the same buffers for the same transform (cache, no leak)', () => {
    const optical = createPerspectiveTransform(0.4, 0.2);
    const projection = frameProjection(IDENTITY_GEOMETRY, optical, ASPECT);
    const alpha = { width: 8, height: 8, data: new Uint8Array(64).fill(128) };
    const first = projectAlphaToFrame(alpha, projection);
    const second = projectAlphaToFrame(alpha, frameProjection(IDENTITY_GEOMETRY, optical, ASPECT));
    expect(second).toBe(first);
  });

  it('projects the depth field the same way', () => {
    const optical = createPerspectiveTransform(0, 0.6);
    const projection = frameProjection(IDENTITY_GEOMETRY, optical, ASPECT);
    const data = new Float32Array(16);
    for (let index = 0; index < data.length; index++) data[index] = index / 15;
    const projected = projectDepthToFrame({ width: 4, height: 4, data }, projection)!;
    expect(projected.data).toHaveLength(16);
    expect(Math.max(...projected.data)).toBeLessThanOrEqual(1);
    expect(Math.min(...projected.data)).toBeGreaterThanOrEqual(0);
  });
});

describe('GuidedUprightPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    store.setState(store.getInitialState(), true);
    store.getState().setImage(photo());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  function render() {
    act(() => {
      root.render(<GuidedUprightPanel />);
    });
  }

  function click(testId: string) {
    const element = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
    expect(element).not.toBeNull();
    act(() => {
      element!.click();
    });
  }

  it('arms guide lines and switches the axis', () => {
    render();
    expect(store.getState().guidedUpright.active).toBe(false);
    click('guided-upright-toggle');
    expect(store.getState().guidedUpright.active).toBe(true);
    render();
    click('guided-upright-mode-horizontal');
    expect(store.getState().guidedUpright.mode).toBe('horizontal');
  });

  it('shows the residual angle and crop share once two guides exist', () => {
    applyGuides();
    render();
    const metrics = container.querySelector('[data-testid="guided-upright-metrics"]');
    expect(metrics).not.toBeNull();
    expect(metrics!.textContent).toContain('Crop kept');
  });

  it('marks a near-parallel rotation as an approximation, with the residual it leaves', () => {
    store.getState().setImage(photo(1400, 2450));
    store.getState().setGuidedUpright(
      {
        active: true,
        mode: 'vertical',
        guides: [
          { a: { x: 0.075, y: 0.1 }, b: { x: 0.055, y: 0.6 } },
          { a: { x: 0.16, y: 0.06 }, b: { x: 0.185, y: 0.5 } },
        ],
      },
      false,
    );
    render();
    const metrics = container.querySelector('[data-testid="guided-upright-metrics"]');
    expect(metrics?.textContent).toContain('Rotate only · approx.');
    const note = container.querySelector('[data-testid="guided-upright-approximation"]');
    expect(note?.textContent).toMatch(/Near-parallel lines/);
    expect(note?.textContent).toMatch(/Residual\s+\d+\.\d{2}°/);
  });

  it('explains a rejection instead of silently doing nothing', () => {
    const state = store.getState();
    state.setGuidedUpright(
      {
        active: true,
        guides: [
          { a: { x: 0.1, y: 0.1 }, b: { x: 0.8, y: 0.7 } },
          guides[1],
        ],
      },
      false,
    );
    render();
    const message = container.querySelector('[data-testid="guided-upright-message"]');
    expect(message?.textContent).toMatch(/vertical/i);
  });

  it('resets back to the untouched frame', () => {
    applyGuides();
    render();
    click('guided-upright-reset');
    expect(store.getState().optical).toBeNull();
    expect(store.getState().guidedUpright.guides).toHaveLength(0);
  });
});

describe('guided upright normalisation', () => {
  it('clamps guides into the photo and drops degenerate ones', () => {
    const normalized = normalizeGuidedUpright({
      guides: [
        { a: { x: -0.1, y: 0.2 }, b: { x: 1.2, y: 0.9 } },
        { a: { x: 0.5, y: 0.5 }, b: { x: 0.5, y: 0.5 } },
      ],
    });
    expect(normalized.guides).toHaveLength(1);
    expect(normalized.guides[0].a.x).toBe(0);
    expect(normalized.guides[0].b.x).toBe(1);
  });
});
