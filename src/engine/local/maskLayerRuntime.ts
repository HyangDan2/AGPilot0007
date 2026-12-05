/**
 * WO-HF-04 · WO-02/WO-07 — glues the mask contract to the photo.
 *
 * One call answers "what does this mask state look like on this photo, in this
 * frame?" — geometry-aware, matte-aware, cached by everything that can change
 * the answer. The preview, the overlay and the exporter all go through here, so
 * there is exactly one compiled result per edit rather than one per consumer.
 */
import type { DecodedImage } from '../image/decoder';
import { getMaskSourcePixels } from '../image/maskSourcePixels';
import type { GeometryTransform } from '../contracts/geometry';
import type { OpticalTransform } from '../contracts/optical';
import { frameProjection, projectAlphaToFrame } from '../geometry/frameProjection';
import type { MaskLayerState } from '../contracts/maskLayers';
import {
  compileMaskLayers,
  maskGridFor,
  maskLayerCompileKey,
  type CompiledMaskLayerState,
  type MaskGrid,
} from './maskLayerRaster';

export interface MaskLayerRuntimeInput {
  state: MaskLayerState;
  image: DecodedImage | null | undefined;
  geometry: GeometryTransform | null | undefined;
  optical: OpticalTransform | null | undefined;
  matteAlpha: Uint8Array | null;
  matteWidth: number;
  matteHeight: number;
  matteVersion: number;
  /** Grid short side override (tests use a small grid). */
  shortSide?: number;
}

export interface MaskLayerRuntime {
  compiled: CompiledMaskLayerState;
  projectionKey: string;
  grid: MaskGrid;
  key: string;
}

let cache: { key: string; runtime: MaskLayerRuntime } | null = null;

export function compileMaskLayersForPhoto(input: MaskLayerRuntimeInput): MaskLayerRuntime {
  const {
    state,
    image,
    geometry,
    optical,
    matteAlpha,
    matteWidth,
    matteHeight,
    matteVersion,
  } = input;
  // The mask grid follows the photo as captured; the camera rotation is already
  // baked by the decoder, so the captured aspect is the source aspect.
  const aspect =
    image && image.originalHeight > 0 ? image.originalWidth / image.originalHeight : 1;
  const projection = frameProjection(geometry, optical, aspect);
  const grid = maskGridFor(aspect, input.shortSide);
  const photoKey = image ? (image.workspaceKey ?? image.sourceUrl ?? image.name ?? null) : null;
  const key = maskLayerCompileKey({
    state,
    projectionKey: projection?.key ?? 'identity',
    photoKey,
    matteVersion,
    grid,
  });
  if (cache && cache.key === key) return cache.runtime;

  const matte = matteAlpha
    ? projectAlphaToFrame({ width: matteWidth, height: matteHeight, data: matteAlpha }, projection)
    : null;

  const compiled = compileMaskLayers(state, {
    grid,
    map: projection ? projection.map : (point) => point,
    sourceAspect: aspect,
    subjectAlpha: matte ? { width: matte.width, height: matte.height, data: matte.data } : null,
    pixels: getMaskSourcePixels(image),
  });
  const runtime: MaskLayerRuntime = {
    compiled,
    projectionKey: projection?.key ?? 'identity',
    grid,
    key,
  };
  cache = { key, runtime };
  return runtime;
}

/** Drops the compiled entry (photo switch, tests). */
export function resetMaskLayerRuntimeCache(): void {
  cache = null;
}
