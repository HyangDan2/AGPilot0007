import { beforeEach, describe, expect, it } from 'vitest';
import { createEditState } from '../src/engine/contracts/editState';
import { IDENTITY_GEOMETRY, normalizeGeometry, type GeometryTransform } from '../src/engine/contracts/geometry';
import { createOpticalTransform, IDENTITY_OPTICAL_HOMOGRAPHY } from '../src/engine/contracts/optical';
import { RECIPE_SCHEMA_V9 } from '../src/engine/contracts/recipeV9';
import { renderPlanFingerprint, resolveRenderPlan } from '../src/engine/contracts/renderPlan';
import { geometryOutputSize } from '../src/engine/optical/geometry';
import { createQ02RenderRegistry, Q02_GEOMETRY_MODULE_ID, Q02_OPTICAL_MODULE_ID } from '../src/engine/optical/modules';
import { createPerspectiveTransform, normalizeOpticalTransform } from '../src/engine/optical/transform';
import { assertRenderPlanParity } from '../src/engine/pipeline/renderPipeline';
import type { RenderSettings } from '../src/engine/pipeline/renderSettings';
import { planTiles } from '../src/engine/renderer/tiledExport';
import { buildCurrentRecipeObject } from '../src/mcp/tools';
import { useEditorStore } from '../src/stores/editorStore';
import { validateRecipeJSON } from '../src/stores/recipeStore';
import { DEFAULT_ADJUSTMENTS } from '../src/types/film';

function assertZeroGapOddTileCoverage(
  frameWidth: number,
  frameHeight: number,
  maxTileEdge: number,
  overlap: number,
): void {
  const plan = planTiles(frameWidth, frameHeight, maxTileEdge, overlap);

  expect(plan.columns * plan.rows).toBe(plan.tiles.length);
  expect(plan.tiles.length).toBeGreaterThan(1);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxRight = 0;
  let maxBottom = 0;

  const covered = new Uint8Array(frameWidth * frameHeight);
  for (const tile of plan.tiles) {
    expect(Number.isInteger(tile.x)).toBe(true);
    expect(Number.isInteger(tile.y)).toBe(true);
    expect(Number.isInteger(tile.width)).toBe(true);
    expect(Number.isInteger(tile.height)).toBe(true);
    expect(tile.width).toBeGreaterThan(0);
    expect(tile.height).toBeGreaterThan(0);
    expect(tile.width).toBeLessThanOrEqual(maxTileEdge);
    expect(tile.height).toBeLessThanOrEqual(maxTileEdge);
    expect(tile.x).toBeGreaterThanOrEqual(0);
    expect(tile.y).toBeGreaterThanOrEqual(0);
    expect(tile.x + tile.width).toBeLessThanOrEqual(frameWidth);
    expect(tile.y + tile.height).toBeLessThanOrEqual(frameHeight);

    minX = Math.min(minX, tile.x);
    minY = Math.min(minY, tile.y);
    maxRight = Math.max(maxRight, tile.x + tile.width);
    maxBottom = Math.max(maxBottom, tile.y + tile.height);

    for (let y = tile.y; y < tile.y + tile.height; y++) {
      const rowOffset = y * frameWidth;
      covered.fill(1, rowOffset + tile.x, rowOffset + tile.x + tile.width);
    }
  }

  expect(minX).toBe(0);
  expect(minY).toBe(0);
  expect(maxRight).toBe(frameWidth);
  expect(maxBottom).toBe(frameHeight);
  expect(covered.indexOf(0)).toBe(-1);
}

describe('Odd-dimension tile coverage parity (3073x2049, 4097x2731)', () => {
  it.each([
    { width: 3073, height: 2049, maxTileEdge: 1024, overlap: 32 },
    { width: 3073, height: 2049, maxTileEdge: 777, overlap: 21 },
    { width: 3073, height: 2049, maxTileEdge: 1536, overlap: 0 },
    { width: 4097, height: 2731, maxTileEdge: 1024, overlap: 32 },
    { width: 4097, height: 2731, maxTileEdge: 1365, overlap: 29 },
    { width: 4097, height: 2731, maxTileEdge: 2048, overlap: 0 },
  ])(
    'covers every pixel of $widthx$height (edge=$maxTileEdge, overlap=$overlap) with zero gaps and exact bounds',
    ({ width, height, maxTileEdge, overlap }) => {
      assertZeroGapOddTileCoverage(width, height, maxTileEdge, overlap);
    },
  );

  it('keeps zero-gap exact bounds after quarter-turn rotation & crop on odd dimensions', () => {
    const geometry: GeometryTransform = {
      rotation: 90,
      straighten: 0,
      flipHorizontal: true,
      flipVertical: false,
      crop: { x: 0.05, y: 0.1, width: 0.85, height: 0.75 },
    };
    const rotated = geometryOutputSize(geometry, 4097, 2731);
    expect(rotated.width).toBeGreaterThan(0);
    expect(rotated.height).toBeGreaterThan(0);
    assertZeroGapOddTileCoverage(rotated.width, rotated.height, 1024, 24);
  });
});

describe('createEditState & BL-09 geometry + optical serialization', () => {
  beforeEach(() => {
    useEditorStore.getState().resetAdjustments();
    useEditorStore.getState().resetGeometry();
    useEditorStore.getState().resetOptical();
  });

  it('preserves neutral default geometry in createEditState with zero regression', () => {
    const neutral = createEditState();
    expect(neutral.activeFilmId).toBe('FS-001');
    expect(neutral.activePresetId).toBeNull();
    expect(neutral.geometry).toEqual(IDENTITY_GEOMETRY);

    const roundTripped = createEditState(JSON.parse(JSON.stringify(neutral)));
    expect(roundTripped).toEqual(neutral);
  });

  it('preserves non-identity geometry fields cleanly across createEditState JSON round-trips', () => {
    const geometry: GeometryTransform = {
      rotation: 270,
      straighten: -4.25,
      flipHorizontal: true,
      flipVertical: false,
      crop: { x: 0.125, y: 0.08, width: 0.75, height: 0.84 },
    };
    const state = createEditState({
      activeFilmId: 'FS-004',
      geometry,
    });
    expect(state.geometry).toEqual(geometry);

    const serialized = JSON.stringify(state);
    const restored = createEditState(JSON.parse(serialized));
    expect(restored.geometry).toEqual(geometry);
    expect(restored.activeFilmId).toBe('FS-004');
  });

  it('preserves BL-09 geometry and optical fields across RenderSettings, renderPlan parity, and v9 recipe serialization', () => {
    const geometry = normalizeGeometry({
      rotation: 90,
      straighten: 2.5,
      flipHorizontal: false,
      flipVertical: true,
      crop: { x: 0.1, y: 0.15, width: 0.8, height: 0.7 },
    });
    const baseOptical = createPerspectiveTransform(0.35, -0.2);
    const optical = normalizeOpticalTransform({
      ...baseOptical,
      distortion: { k1: -0.06, k2: 0.015, p1: 0.002, p2: -0.001 },
    });

    const settings: RenderSettings = {
      filmId: 'FS-002',
      adjustments: { ...DEFAULT_ADJUSTMENTS, exposure: 0.5 },
      geometry,
      optical,
    };

    const registry = createQ02RenderRegistry();
    const previewPlan = resolveRenderPlan(settings, 'preview', registry);
    const exportPlan = resolveRenderPlan(settings, 'export', registry);
    expect(renderPlanFingerprint(previewPlan)).toBe(renderPlanFingerprint(exportPlan));
    expect(assertRenderPlanParity(settings, registry)).toBe(renderPlanFingerprint(previewPlan));
    expect(previewPlan.features).toContain(Q02_GEOMETRY_MODULE_ID);
    expect(previewPlan.features).toContain(Q02_OPTICAL_MODULE_ID);

    // JSON serialization preserves geometry & optical fields cleanly
    const roundTrippedSettings = JSON.parse(JSON.stringify(settings)) as RenderSettings;
    expect(normalizeGeometry(roundTrippedSettings.geometry)).toEqual(geometry);
    expect(normalizeOpticalTransform(roundTrippedSettings.optical)).toEqual(optical);

    // v9 recipe JSON validation preserves geometry & optical fields cleanly
    const recipePayload = {
      id: 'bl09-recipe-1',
      name: 'BL-09 Framing + Optical',
      baseFilmId: 'FS-002',
      profileVersion: '1.0.0',
      adjustments: { ...DEFAULT_ADJUSTMENTS, exposure: 0.5 },
      createdAt: 1735000000000,
      updatedAt: 1735000000000,
      schemaVersion: RECIPE_SCHEMA_V9,
      geometry,
      optical,
    };
    const parsedRecipe = validateRecipeJSON(JSON.stringify(recipePayload));
    expect(parsedRecipe.schemaVersion).toBe(RECIPE_SCHEMA_V9);
    expect(parsedRecipe.geometry).toEqual(geometry);
    expect(parsedRecipe.optical).toEqual(optical);

    // Editor store + MCP recipe serializer (BL-09) preserves geometry & optical when active,
    // and keeps identity optical omitted when neutral.
    const neutralRecipe = buildCurrentRecipeObject('Neutral');
    expect(neutralRecipe.geometry).toEqual(IDENTITY_GEOMETRY);
    expect(neutralRecipe.optical).toBeUndefined();

    useEditorStore.getState().setGeometry(geometry, true);
    useEditorStore.getState().setOptical(optical, true);
    const activeRecipe = buildCurrentRecipeObject('Active BL-09');
    expect(activeRecipe.schemaVersion).toBeGreaterThanOrEqual(RECIPE_SCHEMA_V9);
    expect(activeRecipe.geometry).toEqual(geometry);
    expect(activeRecipe.optical).toEqual(optical);

    const identityOpt = createOpticalTransform({ homography: [...IDENTITY_OPTICAL_HOMOGRAPHY] });
    useEditorStore.getState().setOptical(identityOpt, true);
    const resetOptRecipe = buildCurrentRecipeObject('Identity Optical');
    expect(resetOptRecipe.optical).toBeUndefined();
    expect(resetOptRecipe.geometry).toEqual(geometry);
  });
});
