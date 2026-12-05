/**
 * WO-HF-04 · WO-07/WO-08 — compiled mask layers → render stage plan.
 *
 * The renderer keeps taking the CP3 `LocalStagePlan` (one RGBA canvas per group,
 * coverage in the red channel, adjustments in three vec4 slots), so nothing in
 * the WebGL shader or the uniform binding changes. What changes is where the
 * canvases come from: each layer's alpha buffer is upscaled from the mask grid
 * to the render size here, once per (plan, size), instead of being rasterized
 * per pixel at preview/export resolution.
 *
 * Because the same grid is upscaled for the preview and for the full-resolution
 * export, both see the same coverage up to the bilinear interpolation of the
 * same buffer — the parity WO-08 asks for. `maskLayerPlanKey` is the renderer's
 * cache identity: a slider move re-plans, a re-render does not.
 */
import type { LocalStageGroup, LocalStagePlan } from './maskRaster';
import { compiledMaskLayersActive, type CompiledMaskLayer, type CompiledMaskLayerState } from './maskLayerRaster';

export const MASK_LAYER_STAGE_MAX = 8;

export interface MaskLayerStagePlan extends LocalStagePlan {
  /** Layer ids in group order, so the overlay and the plan agree. */
  layerIds: string[];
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
  return canvas;
}

function upscale(canvas: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
  if (canvas.width === width && canvas.height === height) return canvas;
  const target = document.createElement('canvas');
  target.width = width;
  target.height = height;
  const context = target.getContext('2d');
  if (!context) throw new Error('Mask stage requires a 2D canvas context');
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(canvas, 0, 0, width, height);
  return target;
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
  const active = compiled.layers.filter(
    (layer) => layer.enabled && Object.keys(layer.adjustment).length > 0,
  );
  if (active.length === 0) return null;
  const groups: LocalStageGroup[] = [];
  const masks: HTMLCanvasElement[] = [];
  const layerIds: string[] = [];
  for (const layer of active.slice(0, MASK_LAYER_STAGE_MAX)) {
    const gridCanvas = createCoverageCanvas(layer);
    masks.push(upscale(gridCanvas, width, height));
    groups.push({
      adjustment: { ...layer.adjustment },
      opacity: layer.opacity,
      blend: 'add',
    });
    layerIds.push(layer.id);
  }
  return { width, height, groups, masks, layerIds };
}

/** Renderer cache identity: the compiled buffers, their order and the size. */
export function maskLayerPlanKey(
  compiled: CompiledMaskLayerState | null | undefined,
  width: number,
  height: number,
): string | null {
  if (!compiled || !compiledMaskLayersActive(compiled)) return null;
  return JSON.stringify({
    width,
    height,
    layers: compiled.layers
      .filter((layer) => layer.enabled && Object.keys(layer.adjustment).length > 0)
      .map((layer) => [layer.id, layer.revision, layer.opacity, layer.adjustment]),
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
