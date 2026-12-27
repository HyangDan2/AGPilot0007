/**
 * WO-HF-04.2.1 — Mask Quality & Editing UX Correction.
 *
 * FIX-01 hole filling, FIX-02 working-grid choice + edge-aware upsample,
 * FIX-04 the worker job/cache semantics, FIX-05 honest failure, FIX-03 the three
 * editing states. The real-photo UAT lives in `tools/qa/hf0421-uat.mjs`; these
 * tests pin the behaviour so a regression fails here first.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fillMaskHoles } from '../src/engine/local/maskHoleFill';
import {
  GRABCUT_MAX_NODES,
  GRABCUT_MAX_NODES_MOBILE,
  OBJECT_TARGET_BOX_SHORT,
  chooseWorkGrid,
  solveObjectSelection,
  type ObjectSelectionContext,
} from '../src/engine/local/objectSelection';
import {
  applyObjectSolveResult,
  invalidateAllObjectCoverage,
  objectCoverageForSource,
  resetObjectCoverageForTests,
  setObjectSolveScheduler,
  type ObjectCoverageJob,
} from '../src/engine/local/objectSelectionAsync';
import {
  compileMaskLayer,
  createSourceCoordinateGrid,
  maskGridFor,
  type MaskSourceContext,
} from '../src/engine/local/maskLayerRaster';
import type { MaskLayer, MaskObjectSource } from '../src/engine/contracts/maskLayers';
import { useEditorStore } from '../src/stores/editorStore';
import { useMaskLayerUiStore } from '../src/stores/maskLayerStore';
import { normalizeMaskLayerState } from '../src/engine/contracts/maskLayers';

// ---------------------------------------------------------------------------
// Synthetic scenes
// ---------------------------------------------------------------------------

const lcg = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

interface Scene {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  truth: Uint8Array;
}

/**
 * A portrait stand-in: a skin-toned head disc on a green-ish background, with a
 * dark eye pair and a dark mouth **inside** the head — the exact shape GrabCut
 * leaves as holes — plus a real enclosed background gap (an ear gap) that must
 * survive.
 */
function makeFaceScene(width = 480, height = 640): Scene {
  const data = new Uint8ClampedArray(width * height * 4);
  const truth = new Uint8Array(width * height);
  const random = lcg(424242);
  const cx = width * 0.5;
  const cy = height * 0.48;
  const rx = width * 0.28;
  const ry = height * 0.30;
  const inside = (x: number, y: number) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
  const eye = (x: number, y: number, ox: number, oy: number) =>
    ((x - ox) / (width * 0.035)) ** 2 + ((y - oy) / (height * 0.022)) ** 2 <= 1;
  const mouth = (x: number, y: number) =>
    ((x - cx) / (width * 0.075)) ** 2 + ((y - (cy + ry * 0.45)) / (height * 0.018)) ** 2 <= 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const offset = index * 4;
      const noise = (random() - 0.5) * 14;
      if (!inside(x, y)) {
        // Background: a green, banded wall — clearly not skin.
        const band = Math.floor(y / 24) % 2 === 0 ? 0 : 18;
        data[offset] = 46 + band + noise;
        data[offset + 1] = 104 + band + noise;
        data[offset + 2] = 58 + band * 0.5 + noise;
      } else {
        truth[index] = 1;
        const dark = eye(x, y, cx - rx * 0.42, cy - ry * 0.22) || eye(x, y, cx + rx * 0.42, cy - ry * 0.22) || mouth(x, y);
        if (dark) {
          // The eye/mouth pixels are exactly the wall's colour: that is why the
          // cut prefers "background" there and leaves an enclosed hole.
          data[offset] = 46 + noise * 0.4;
          data[offset + 1] = 104 + noise * 0.4;
          data[offset + 2] = 58 + noise * 0.4;
        } else {
          data[offset] = 206 + noise;
          data[offset + 1] = 158 + noise * 0.7;
          data[offset + 2] = 132 + noise * 0.6;
        }
      }
      data[offset + 3] = 255;
    }
  }
  return { width, height, data, truth };
}

function contextFor(scene: Scene): MaskSourceContext {
  return {
    grid: maskGridFor(scene.width / scene.height),
    map: (point) => point,
    sourceAspect: scene.width / scene.height,
    subjectAlpha: null,
    pixels: { width: scene.width, height: scene.height, data: scene.data },
  };
}

function objectSource(patch: Partial<MaskObjectSource> = {}): MaskObjectSource {
  return {
    type: 'object',
    mode: 'add',
    algorithm: 'grabcut',
    rect: { x: 0.2, y: 0.16, width: 0.6, height: 0.66 },
    components: 5,
    iterations: 3,
    edgeSensitivity: 0.55,
    foregroundStrokes: [],
    backgroundStrokes: [],
    ...patch,
  };
}

function coordsFor(ctx: MaskSourceContext): Float32Array {
  return createSourceCoordinateGrid({
    grid: ctx.grid,
    map: ctx.map,
    sourceAspect: ctx.sourceAspect,
    subjectAlpha: null,
    pixels: ctx.pixels,
  }).coords;
}

function layerFor(source: MaskObjectSource): MaskLayer {
  return {
    id: 'layer-object',
    name: 'Object 1',
    sourceImageId: 'photo',
    sources: [source],
    enabled: true,
    inverted: false,
    feather: 0,
    opacity: 1,
    adjustment: {},
    revision: 1,
    adjustmentRevision: 1,
  };
}

/** Counts enclosed background components of a coverage map (a hole detector). */
function enclosedHoles(coverage: Float32Array, width: number, height: number): number[] {
  const binary = new Uint8Array(coverage.length);
  for (let index = 0; index < coverage.length; index++) binary[index] = coverage[index] >= 0.5 ? 1 : 0;
  const exterior = new Uint8Array(coverage.length);
  const queue: number[] = [];
  const seed = (index: number) => {
    if (binary[index] || exterior[index]) return;
    exterior[index] = 1;
    queue.push(index);
  };
  for (let x = 0; x < width; x++) {
    seed(x);
    seed((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    seed(y * width);
    seed(y * width + width - 1);
  }
  for (let head = 0; head < queue.length; head++) {
    const index = queue[head];
    const x = index % width;
    const y = (index - x) / width;
    if (x > 0) seed(index - 1);
    if (x + 1 < width) seed(index + 1);
    if (y > 0) seed(index - width);
    if (y + 1 < height) seed(index + width);
  }
  const seen = new Uint8Array(coverage.length);
  const sizes: number[] = [];
  for (let index = 0; index < coverage.length; index++) {
    if (binary[index] || exterior[index] || seen[index]) continue;
    const stack = [index];
    seen[index] = 1;
    let size = 0;
    while (stack.length) {
      const cell = stack.pop() as number;
      size += 1;
      const x = cell % width;
      const y = (cell - x) / width;
      const push = (next: number) => {
        if (!binary[next] && !exterior[next] && !seen[next]) {
          seen[next] = 1;
          stack.push(next);
        }
      };
      if (x > 0) push(cell - 1);
      if (x + 1 < width) push(cell + 1);
      if (y > 0) push(cell - width);
      if (y + 1 < height) push(cell + width);
    }
    sizes.push(size);
  }
  return sizes;
}

afterEach(() => {
  resetObjectCoverageForTests();
  invalidateAllObjectCoverage();
});

// ---------------------------------------------------------------------------
// FIX-01 — hole filling
// ---------------------------------------------------------------------------

describe('FIX-01 mask hole filling', () => {
  const grid = { width: 60, height: 40 };

  /** A solid 20×30 block with holes punched in it. */
  function blockMask(holes: { x: number; y: number; w: number; h: number }[]): Float32Array {
    const mask = new Float32Array(grid.width * grid.height);
    for (let y = 8; y < 32; y++) {
      for (let x = 16; x < 44; x++) mask[y * grid.width + x] = 1;
    }
    for (const hole of holes) {
      for (let y = hole.y; y < hole.y + hole.h; y++) {
        for (let x = hole.x; x < hole.x + hole.w; x++) mask[y * grid.width + x] = 0;
      }
    }
    return mask;
  }

  it('fills an eye-sized enclosed hole and leaves a large enclosed gap alone', () => {
    const small = { x: 24, y: 15, w: 4, h: 3 };
    const large = { x: 20, y: 22, w: 12, h: 7 };
    const result = fillMaskHoles({
      mask: blockMask([small, large]),
      width: grid.width,
      height: grid.height,
    });
    const at = (x: number, y: number) => result.data[y * grid.width + x];
    expect(at(25, 16)).toBe(1);
    expect(result.stats.holesFilled).toBe(1);
    // The large enclosed gap is real background: the arm-against-body case.
    expect(at(26, 25)).toBe(0);
    expect(result.stats.holes).toBe(2);
  });

  it('never writes over a protected cell (a − hint or a Remove brush)', () => {
    const hole = { x: 24, y: 15, w: 4, h: 3 };
    const protect = new Uint8Array(grid.width * grid.height);
    protect[16 * grid.width + 25] = 1;
    const result = fillMaskHoles(
      { mask: blockMask([hole]), width: grid.width, height: grid.height, protect },
      {},
    );
    expect(result.data[16 * grid.width + 25]).toBe(0);
    expect(result.stats.holesFilled).toBe(0);
    expect(result.stats.protectedCells).toBe(1);
  });

  it('bridges a one-cell break and drops isolated dust', () => {
    const mask = blockMask([]);
    // A one-cell vertical break in the block.
    for (let y = 8; y < 32; y++) mask[y * grid.width + 30] = 0;
    // Dust far from the object.
    mask[2 * grid.width + 2] = 1;
    const result = fillMaskHoles({ mask, width: grid.width, height: grid.height });
    // The break is a "hole" that reaches the block's edge, so it is not enclosed;
    // the closing pass is what repairs it.
    expect(result.stats.closedCells).toBeGreaterThan(0);
    expect(result.data[20 * grid.width + 30]).toBe(1);
    // The island is gone.
    expect(result.stats.islandsRemoved).toBe(1);
    expect(result.data[2 * grid.width + 2]).toBe(0);
  });

  it('does nothing to a mask that is already solid', () => {
    const mask = blockMask([]);
    const result = fillMaskHoles({ mask, width: grid.width, height: grid.height });
    expect(result.stats.holesFilled).toBe(0);
    expect(result.stats.closedCells).toBe(0);
    expect(result.stats.islandsRemoved).toBe(0);
    expect(Array.from(result.data)).toEqual(Array.from(mask));
  });

  it('fills the eye and mouth holes of a real cut (the whole solve)', () => {
    const scene = makeFaceScene();
    const ctx = contextFor(scene);
    const result = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    expect(result.status).toBe('ok');
    const holes = enclosedHoles(result.coverage, ctx.grid.width, ctx.grid.height);
    // No eye-sized enclosed hole survives the repair.
    expect(holes.filter((size) => size < 400)).toHaveLength(0);
    // And the repair reports what it did.
    expect(result.stats.holes.holesFilled).toBeGreaterThan(0);
    expect(result.stats.holes.filledCells).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// FIX-02 — adaptive working grid + edge-aware upsample
// ---------------------------------------------------------------------------

describe('FIX-02 working grid and edge quality', () => {
  const region = { x0: 10, y0: 10, width: 300, height: 340, interior: 1_000 };

  it('brings the box short side to the target and never exceeds the region', () => {
    // A small box keeps the region grid: there is nothing to upsample.
    const small = chooseWorkGrid(region, { x: 0.3, y: 0.3, width: 0.1, height: 0.1 }, 384, 384, 192);
    expect(small.limitedBy).toBe('region');
    expect(small.width).toBe(region.width);
    // A box that fills the frame is solved at the target short side, not the grid.
    const big = { ...region, interior: 82_000 };
    const large = chooseWorkGrid(big, { x: 0.05, y: 0.05, width: 0.9, height: 0.9 }, 384, 384, 192);
    expect(large.limitedBy).toBe('target');
    expect(large.width * large.height).toBeLessThan(region.width * region.height);
    expect(large.scale).toBeLessThan(1);
    // A tight budget takes over from the target.
    const tight = chooseWorkGrid(big, { x: 0.05, y: 0.05, width: 0.9, height: 0.9 }, 384, 384, 192, 5_000);
    expect(tight.limitedBy).toBe('nodes');
    expect(tight.width * tight.height).toBeLessThan(large.width * large.height);
  });

  it('keeps the node ceiling for both device budgets', () => {
    const big = { ...region, interior: 94_000 };
    const rect = { x: 0.02, y: 0.02, width: 0.96, height: 0.96 };
    const desktop = chooseWorkGrid(big, rect, 576, 384, OBJECT_TARGET_BOX_SHORT, GRABCUT_MAX_NODES);
    const mobile = chooseWorkGrid(big, rect, 576, 384, OBJECT_TARGET_BOX_SHORT, GRABCUT_MAX_NODES_MOBILE);
    expect(desktop.limitedBy).toBe('target');
    expect(mobile.limitedBy).toBe('nodes');
    expect(mobile.width * mobile.height).toBeLessThan(desktop.width * desktop.height);
  });

  it('solves the default grid finer than 96 and reports the target it used', () => {
    const scene = makeFaceScene();
    const ctx = contextFor(scene);
    const coarse = solveObjectSelection(objectSource(), { ...ctx, targetShortSide: 96 }, coordsFor(ctx));
    const standard = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    expect(standard.stats.targetShortSide).toBe(OBJECT_TARGET_BOX_SHORT);
    expect(standard.stats.workGrid[1]).toBeGreaterThan(coarse.stats.workGrid[1]);
  });

  it('is deterministic for the same job', () => {
    const scene = makeFaceScene();
    const ctx = contextFor(scene);
    const first = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    const second = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    expect(Array.from(first.coverage)).toEqual(Array.from(second.coverage));
  });

  it('puts the coverage where the photo says, not where the box says', () => {
    const scene = makeFaceScene();
    const ctx = contextFor(scene);
    const result = solveObjectSelection(objectSource(), ctx, coordsFor(ctx));
    // Outside the head disc the mask is empty even though the box covers it.
    let outside = 0;
    let outsideCovered = 0;
    for (let y = 0; y < ctx.grid.height; y++) {
      for (let x = 0; x < ctx.grid.width; x++) {
        const u = (x + 0.5) / ctx.grid.width;
        const v = (y + 0.5) / ctx.grid.height;
        const sx = Math.min(scene.width - 1, Math.floor(u * scene.width));
        const sy = Math.min(scene.height - 1, Math.floor(v * scene.height));
        if (scene.truth[sy * scene.width + sx]) continue;
        outside += 1;
        if (result.coverage[y * ctx.grid.width + x] >= 0.5) outsideCovered += 1;
      }
    }
    expect(outsideCovered / outside).toBeLessThan(0.03);
  });
});

// ---------------------------------------------------------------------------
// FIX-04 — worker job semantics (cache, latest-only, epoch)
// ---------------------------------------------------------------------------

describe('FIX-04 object solve scheduling', () => {
  function jobFor(patch: Partial<ObjectCoverageJob> = {}): ObjectCoverageJob {
    const scene = makeFaceScene(240, 320);
    const ctx = contextFor(scene);
    const coords = coordsFor(ctx);
    return {
      key: 'alpha-key::object:0',
      layerId: 'layer-object',
      photoKey: 'photo-a',
      pixelsKey: 'photo-a',
      source: objectSource(),
      grid: ctx.grid,
      coords,
      pixels: ctx.pixels,
      sourceAspect: ctx.sourceAspect,
      projection: null,
      map: (point) => point,
      protect: null,
      nodeBudget: 24_000,
      ...patch,
    };
  }

  it('starts one job per key and applies only the latest answer', () => {
    const posted: { token: number; epoch: number }[] = [];
    setObjectSolveScheduler((_job, epoch, token) => posted.push({ token, epoch }));
    const job = jobFor();
    const first = objectCoverageForSource({
      source: job.source,
      ctx: {
        grid: job.grid,
        map: (point) => point,
        pixels: job.pixels,
        sourceAspect: job.sourceAspect,
        projection: null,
        nodeBudget: job.nodeBudget,
      },
      coords: job.coords,
      alphaKey: 'alpha-key',
      layerId: job.layerId,
      sourceIndex: 0,
      photoKey: job.photoKey,
      protect: null,
    });
    expect(first.state).toBe('solving');
    expect(first.coverage).toBeNull();
    expect(posted).toHaveLength(1);

    // A second compile for the same key must not post a second cut.
    objectCoverageForSource({
      source: job.source,
      ctx: {
        grid: job.grid,
        map: (point) => point,
        pixels: job.pixels,
        sourceAspect: job.sourceAspect,
        projection: null,
        nodeBudget: job.nodeBudget,
      },
      coords: job.coords,
      alphaKey: 'alpha-key',
      layerId: job.layerId,
      sourceIndex: 0,
      photoKey: job.photoKey,
      protect: null,
    });
    expect(posted).toHaveLength(1);

    // The answer for the current token lands.
    const coverage = new Float32Array(job.grid.width * job.grid.height).fill(1);
    const applied = applyObjectSolveResult({
      key: first.key,
      epoch: posted[0].epoch,
      token: posted[0].token + 1,
      ok: true,
      coverage,
    });
    expect(applied).toBe(false);
    const good = applyObjectSolveResult({
      key: first.key,
      epoch: posted[0].epoch,
      token: posted[0].token,
      ok: true,
      coverage,
    });
    expect(good).toBe(true);
  });

  it('drops an answer from before a photo switch (epoch)', () => {
    const posted: { token: number; epoch: number }[] = [];
    setObjectSolveScheduler((_job, epoch, token) => posted.push({ token, epoch }));
    const job = jobFor();
    const started = objectCoverageForSource({
      source: job.source,
      ctx: {
        grid: job.grid,
        map: (point) => point,
        pixels: job.pixels,
        sourceAspect: job.sourceAspect,
        projection: null,
        nodeBudget: job.nodeBudget,
      },
      coords: job.coords,
      alphaKey: 'alpha-key',
      layerId: job.layerId,
      sourceIndex: 0,
      photoKey: job.photoKey,
      protect: null,
    });
    invalidateAllObjectCoverage();
    const applied = applyObjectSolveResult({
      key: started.key,
      epoch: posted[0].epoch,
      token: posted[0].token,
      ok: true,
      coverage: new Float32Array(job.grid.width * job.grid.height).fill(1),
    });
    expect(applied).toBe(false);
  });

  it('reports pending and then failed through the rasterizer', () => {
    const scene = makeFaceScene(240, 320);
    const ctx = contextFor(scene);
    const coords = createSourceCoordinateGrid({
      grid: ctx.grid,
      map: ctx.map,
      sourceAspect: ctx.sourceAspect,
      subjectAlpha: null,
      pixels: ctx.pixels,
    });
    const scheduled: { token: number; epoch: number }[] = [];
    setObjectSolveScheduler((_job, epoch, token) => scheduled.push({ token, epoch }));
    const layer = layerFor(objectSource());
    const first = compileMaskLayer(layer, { ...ctx, photoKey: 'photo-a' }, coords);
    // FIX-04 — the layer is not broken while it waits: it reports pending.
    expect(first.objectPending).toBe(true);
    expect(first.objectFailed).toBe(false);
    expect(first.objectKey).not.toBeNull();

    // FIX-05 — the same layer after a failure says so and keeps the key.
    applyObjectSolveResult({
      key: first.objectKey as string,
      epoch: scheduled[0].epoch,
      token: scheduled[0].token,
      ok: false,
      failure: 'no-pixels',
    });
    const second = compileMaskLayer(layer, { ...ctx, photoKey: 'photo-a' }, coords);
    expect(second.objectFailed).toBe(true);
    expect(second.objectFailure).toBe('no-pixels');
    expect(second.objectPending).toBe(false);
  });

  it('serves a second compile from the cache without another job', () => {
    const posted: { token: number; epoch: number }[] = [];
    setObjectSolveScheduler((_job, epoch, token) => posted.push({ token, epoch }));
    const job = jobFor();
    const args = {
      source: job.source,
      ctx: {
        grid: job.grid,
        map: (point: { x: number; y: number }) => point,
        pixels: job.pixels,
        sourceAspect: job.sourceAspect,
        projection: null,
        nodeBudget: job.nodeBudget,
      },
      coords: job.coords,
      alphaKey: 'alpha-key',
      layerId: job.layerId,
      sourceIndex: 0,
      photoKey: job.photoKey,
      protect: null,
    };
    objectCoverageForSource(args);
    const coverage = new Float32Array(job.grid.width * job.grid.height).fill(0.5);
    applyObjectSolveResult({
      key: `${args.alphaKey}::object:0`,
      epoch: posted[0].epoch,
      token: posted[0].token,
      ok: true,
      coverage,
    });
    const second = objectCoverageForSource(args);
    expect(second.state).toBe('ready');
    expect(second.coverage).toBe(coverage);
    expect(posted).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// FIX-05 — failure handling
// ---------------------------------------------------------------------------

describe('FIX-05 object failure handling', () => {
  it('reports a failure instead of returning the rectangle', () => {
    const scene = makeFaceScene(240, 320);
    const ctx = contextFor(scene);
    const result = solveObjectSelection(
      objectSource(),
      { ...ctx, pixels: null } as ObjectSelectionContext,
      coordsFor(ctx),
    );
    expect(result.status).toBe('failed');
    expect(result.failure).toBe('no-pixels');
    expect(result.coverage.every((value) => value === 0)).toBe(true);
  });

  it('reports a degenerate trimap', () => {
    const scene = makeFaceScene(240, 320);
    const ctx = contextFor(scene);
    const hinted = objectSource({
      foregroundStrokes: [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], size: 1.4, feather: 0, flow: 1 }],
    });
    const result = solveObjectSelection(hinted, ctx, coordsFor(ctx));
    // A + hint that covers the whole box leaves nothing undecided.
    expect(result.status).toBe('failed');
    expect(result.failure).toBe('degenerate-trimap');
    expect(result.coverage.every((value) => value === 0)).toBe(true);
  });

  it('keeps the last good coverage and the hints while a failure is shown', () => {
    const scene = makeFaceScene(240, 320);
    const ctx = contextFor(scene);
    const coords = coordsFor(ctx);
    const good = solveObjectSelection(objectSource(), ctx, coords);
    expect(good.status).toBe('ok');

    // Feed the cache directly: the "good" solve becomes the last good result of
    // this layer on this photo.
    const base = {
      source: objectSource(),
      ctx: {
        grid: ctx.grid,
        map: (point: { x: number; y: number }) => point,
        pixels: ctx.pixels,
        sourceAspect: ctx.sourceAspect,
        projection: null,
        nodeBudget: 24_000,
      },
      coords,
      alphaKey: 'alpha-good',
      layerId: 'layer-object',
      sourceIndex: 0,
      photoKey: 'photo-a',
      protect: null,
    };
    objectCoverageForSource(base);
    // The inline settle ran synchronously (no scheduler), so the entry is ready
    // and its coverage is the sticky one.
    const ready = objectCoverageForSource({ ...base, alphaKey: 'alpha-good' });
    expect(ready.state).toBe('ready');

    // A new source that cannot be solved: same layer, no pixels.
    const failing = objectCoverageForSource({ ...base, alphaKey: 'alpha-bad', ctx: { ...base.ctx, pixels: null } });
    expect(failing.state).toBe('failed');
    expect(failing.failed).toBe(true);
    expect(failing.failure).toBe('no-pixels');
    // FIX-05: the previous selection is still what the layer shows.
    expect(failing.coverage).not.toBeNull();
    expect(failing.coverage?.length).toBe(ctx.grid.width * ctx.grid.height);
  });
});

// ---------------------------------------------------------------------------
// FIX-03 — the three editing states
// ---------------------------------------------------------------------------

describe('FIX-03 editing states', () => {
  const reset = () => {
    useEditorStore.setState({
      maskLayers: normalizeMaskLayerState(undefined),
      maskLayerSession: null,
      history: useEditorStore.getState().history.slice(0, 1),
      historyIndex: 0,
      canUndo: false,
      canRedo: false,
    });
    useMaskLayerUiStore.getState().closeEditor();
  };

  it('opens on the manager, refines after a create, and goes back', () => {
    reset();
    const ui = useMaskLayerUiStore.getState();
    ui.openEditor('photo');
    expect(useMaskLayerUiStore.getState().stage).toBe('manager');
    expect(useMaskLayerUiStore.getState().editing).toBe(true);

    useMaskLayerUiStore.getState().createLayer('object', 'photo');
    expect(useMaskLayerUiStore.getState().stage).toBe('refine');
    expect(useMaskLayerUiStore.getState().photoTool).toBe('object-rect');

    useMaskLayerUiStore.getState().setStage('adjust');
    // Leaving refinement disarms the paint tool: no stroke lands from the
    // adjustment screen (the overlay is inert there).
    expect(useMaskLayerUiStore.getState().photoTool).toBe('brush');
    useMaskLayerUiStore.getState().setStage('manager');
    expect(useMaskLayerUiStore.getState().stage).toBe('manager');
  });

  it('folds technical parameters and forgets them when the session closes', () => {
    reset();
    useMaskLayerUiStore.getState().openEditor('photo');
    expect(useMaskLayerUiStore.getState().advancedOpen).toBe(false);
    useMaskLayerUiStore.getState().setAdvancedOpen(true);
    expect(useMaskLayerUiStore.getState().advancedOpen).toBe(true);
    useMaskLayerUiStore.getState().closeEditor();
    expect(useMaskLayerUiStore.getState().advancedOpen).toBe(false);
    expect(useMaskLayerUiStore.getState().stage).toBe('manager');
  });

  it('keeps the source index valid when a source is removed', () => {
    reset();
    useMaskLayerUiStore.getState().openEditor('photo');
    useMaskLayerUiStore.getState().createLayer('object', 'photo');
    useMaskLayerUiStore.getState().addSource('brush', 'subtract');
    expect(useMaskLayerUiStore.getState().sourceIndex).toBe(0);
    useMaskLayerUiStore.getState().setSourceIndex(1);
    useMaskLayerUiStore.getState().removeSource(1);
    expect(useMaskLayerUiStore.getState().sourceIndex).toBe(0);
  });
});
