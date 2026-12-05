/**
 * WO-HF-04 · WO-07/WO-08 — compiled mask layers → render stage plan.
 * WO-HF-04.1 · FIX-03/FIX-04 — grid textures, stable identity, uniform-only
 * repaint.
 *
 * The renderer keeps taking the CP3 `LocalStagePlan` (coverage in the red
 * channel, adjustments in three vec4 slots), so the WebGL shader and the uniform
 * binding stay as they are. What changed in the correction:
 *
 *  - FIX-04: the plan no longer upscales the mask grid to the render size. The
 *    grid canvas (~384 px short side) is uploaded as-is and the shader samples
 *    it with the frame UV and LINEAR filtering, i.e. bilinear sampling of the
 *    same buffer for preview and export. A 6000 px export binds a 0.6 MB
 *    texture instead of a 144 MB one.
 *  - FIX-03: canvases are cached by their alpha identity, so a slider move
 *    builds a new plan (uniforms) whose `masks` are the *same canvas objects*.
 *    The renderer compares `maskKeys` and skips the upload.
 */
import type { LocalStageGroup, LocalStagePlan } from './maskRaster';
import {
  compiledMaskLayersActive,
  type CompiledMaskLayer,
  type CompiledMaskLayerState,
} from './maskLayerRaster';
import { recordCanvasBuild, recordPlanBuild } from './maskStageMetrics';

export const MASK_LAYER_STAGE_MAX = 8;

export interface MaskLayerStagePlan extends LocalStagePlan {
  /** Layer ids in group order, so the overlay and the plan agree. */
  layerIds: string[];
  /**
   * Upload identity per group. Two plans with equal keys describe the same
   * coverage buffer, whatever their adjustment values are.
   */
  maskKeys: string[];
}

/** How many grid canvases stay alive; a mask edit cycle never needs more. */
const CANVAS_CACHE_LIMIT = 24;
const canvasCache = new Map<string, HTMLCanvasElement>();
const canvasOrder: string[] = [];

function cacheKeyFor(compiled: CompiledMaskLayerState, layer: CompiledMaskLayer): string {
  // FIX-02: photo id, alpha identity (content, not just a counter), projection
  // and matte version. An undo followed by a different edit reuses a revision
  // number but never the same key, so neither a canvas nor a texture is shared
  // across different coverage.
  return JSON.stringify([
    compiled.photoKey,
    compiled.projectionKey,
    compiled.matteVersion,
    layer.alphaKey,
  ]);
}

function rememberCanvas(key: string, canvas: HTMLCanvasElement): HTMLCanvasElement {
  canvasCache.set(key, canvas);
  canvasOrder.push(key);
  while (canvasOrder.length > CANVAS_CACHE_LIMIT) {
    const oldest = canvasOrder.shift();
    if (oldest === undefined) break;
    canvasCache.delete(oldest);
  }
  return canvas;
}

function createCoverageCanvas(layer: CompiledMaskLayer): HTMLCanvasElement {
  const { width, height, data } = layer.alpha;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Mask stage requires a 2D canvas context');
  const image = context.createImageData(width, height);
  for (let index = 0; index < data.length; index++) {
    const value = Math.round(Math.min(1, Math.max(0, data[index])) * 255);
    const offset = index * 4;
    image.data[offset] = value;
    image.data[offset + 1] = value;
    image.data[offset + 2] = value;
    image.data[offset + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  recordCanvasBuild();
  return canvas;
}

/** Grid-sized RGBA canvas for one compiled layer, reused across plans. */
export function coverageCanvasFor(
  compiled: CompiledMaskLayerState,
  layer: CompiledMaskLayer,
): { canvas: HTMLCanvasElement; key: string } {
  const key = cacheKeyFor(compiled, layer);
  const cached = canvasCache.get(key);
  if (cached) return { canvas: cached, key };
  return { canvas: rememberCanvas(key, createCoverageCanvas(layer)), key };
}

/** Drops every cached grid canvas (photo switch, renderer teardown). */
export function releaseMaskStageCanvases(): void {
  canvasCache.clear();
  canvasOrder.length = 0;
}

/**
 * Builds the stage plan at the requested render size. Returns null when no
 * layer carries an adjustment, so an overlay-only session keeps the untouched
 * colour path.
 */
export function planMaskLayerStage(
  compiled: CompiledMaskLayerState | null | undefined,
  width: number,
  height: number,
): MaskLayerStagePlan | null {
  if (!compiled || !compiledMaskLayersActive(compiled)) return null;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid mask layer stage dimensions');
  }
  // FIX-01: a layer whose matte is not ready carries no coverage; binding an
  // all-zero texture for it would only cost a unit, so it waits out of the
  // stage until the matte lands (the plan key then changes and it joins).
  const active = compiled.layers.filter(
    (layer) => layer.enabled && !layer.matteMissing && Object.keys(layer.adjustment).length > 0,
  );
  if (active.length === 0) return null;
  const groups: LocalStageGroup[] = [];
  const masks: HTMLCanvasElement[] = [];
  const layerIds: string[] = [];
  const maskKeys: string[] = [];
  for (const layer of active.slice(0, MASK_LAYER_STAGE_MAX)) {
    const { canvas, key } = coverageCanvasFor(compiled, layer);
    masks.push(canvas);
    maskKeys.push(key);
    groups.push({
      adjustment: { ...layer.adjustment },
      opacity: layer.opacity,
      blend: 'add',
    });
    layerIds.push(layer.id);
  }
  recordPlanBuild();
  return { width, height, groups, masks, layerIds, maskKeys };
}

/**
 * Renderer cache identity (FIX-02): photo id, alpha identity per layer,
 * projection key, matte version, output specification and the adjustment
 * parameters. A slider move changes the last part only — the plan is rebuilt
 * for its uniforms while the mask keys stay equal, so nothing is uploaded.
 */
export function maskLayerPlanKey(
  compiled: CompiledMaskLayerState | null | undefined,
  width: number,
  height: number,
): string | null {
  if (!compiled || !compiledMaskLayersActive(compiled)) return null;
  return JSON.stringify({
    v: 2,
    photo: compiled.photoKey,
    projection: compiled.projectionKey,
    matte: compiled.matteVersion,
    grid: [compiled.grid.width, compiled.grid.height],
    output: [width, height],
    layers: compiled.layers
      .filter((layer) => layer.enabled && !layer.matteMissing && Object.keys(layer.adjustment).length > 0)
      .map((layer) => [
        layer.id,
        layer.alphaKey,
        layer.adjustmentRevision,
        layer.opacity,
        layer.adjustment,
      ]),
  });
}

/** Grayscale mask canvas at grid size, for the Black & White mask preview. */
export function maskAlphaPreviewCanvas(layer: CompiledMaskLayer): HTMLCanvasElement {
  return createCoverageCanvas(layer);
}

/**
 * Colour-overlay canvas at grid size: coverage becomes alpha over the chosen
 * tint, so the photo shows where the mask applies without hiding the content.
 */
export function maskOverlayCanvas(
  layer: CompiledMaskLayer,
  color: { r: number; g: number; b: number },
): HTMLCanvasElement {
  const { width, height, data } = layer.alpha;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Mask overlay requires a 2D canvas context');
  const image = context.createImageData(width, height);
  for (let index = 0; index < data.length; index++) {
    const offset = index * 4;
    image.data[offset] = Math.round(color.r * 255);
    image.data[offset + 1] = Math.round(color.g * 255);
    image.data[offset + 2] = Math.round(color.b * 255);
    image.data[offset + 3] = Math.round(Math.min(1, Math.max(0, data[index])) * 140);
  }
  context.putImageData(image, 0, 0);
  return canvas;
}
