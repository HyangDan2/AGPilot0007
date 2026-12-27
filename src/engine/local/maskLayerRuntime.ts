/**
 * WO-HF-04 · WO-02/WO-07 — glues the mask contract to the photo.
 * WO-HF-04.1 · FIX-02/FIX-05 — photo isolation and split cache identity.
 *
 * One call answers "what does this mask state look like on this photo, in this
 * frame?" — geometry-aware, matte-aware, cached by everything that can change
 * the answer. The preview, the overlay and the exporter all go through here, so
 * there is exactly one compiled result per edit rather than one per consumer.
 *
 * The cache identity is made of the three revisions the correction asks for:
 *
 *  - photo id and matte version (which photo's alpha this is),
 *  - projection revision (geometry/crop moved the frame),
 *  - each layer's alpha revision + sources (the selection changed).
 *
 * Adjustment values are *not* part of it: they only travel to the renderer plan
 * key, so dragging a slider reuses these buffers (FIX-03).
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
  maskAdjustmentIdentity,
  type CompiledMaskLayerState,
  type MaskGrid,
} from './maskLayerRaster';
import { objectSolveRevision } from './objectSelectionAsync';
import { semanticSolveRevision } from './semanticSolveAsync';
import { GRABCUT_MAX_NODES, GRABCUT_MAX_NODES_MOBILE } from './objectSelection';
import { isMobileDevice } from '../platform/deviceProfile';
import { recordRuntimeCacheHit } from './maskStageMetrics';

export interface MaskLayerRuntimeInput {
  state: MaskLayerState;
  image: DecodedImage | null | undefined;
  geometry: GeometryTransform | null | undefined;
  optical: OpticalTransform | null | undefined;
  matteAlpha: Uint8Array | null;
  matteWidth: number;
  matteHeight: number;
  matteVersion: number;
  /**
   * Photo the matte store says `matteAlpha` belongs to (FIX-05). A matte that
   * does not belong to the photo being compiled is never projected onto it;
   * omitting the field keeps the unit-test path that has no photo bookkeeping.
   */
  mattePhotoKey?: string | null;
  /** Grid short side override (tests use a small grid). */
  shortSide?: number;
  /** FIX-02 — object cut node ceiling (a phone-class device passes the lower one). */
  objectNodeBudget?: number;
}

export interface MaskLayerRuntime {
  compiled: CompiledMaskLayerState;
  projectionKey: string;
  /** Numeric identity of the projection, for plan keys (FIX-02). */
  projectionRevision: number;
  grid: MaskGrid;
  key: string;
  /** Photo the runtime was compiled for. */
  photoKey: string | null;
}

let cache: { key: string; runtime: MaskLayerRuntime } | null = null;

/**
 * FIX-03 — the compiled entry is the alpha half of the answer; the adjustment
 * values live in the layer contract and may change on every slider tick. A
 * cache hit therefore borrows the cached alpha buffers and re-states the
 * current adjustment parameters, so the plan always paints today's values
 * without recompiling anything.
 */
function withCurrentAdjustments(
  compiled: CompiledMaskLayerState,
  state: MaskLayerState,
): CompiledMaskLayerState {
  const byId = new Map(state.layers.map((layer) => [layer.id, layer]));
  return {
    ...compiled,
    layers: compiled.layers.map((layer) => {
      const current = byId.get(layer.id);
      if (!current) return layer;
      return {
        ...layer,
        enabled: current.enabled,
        opacity: current.opacity,
        adjustment: { ...current.adjustment },
        adjustmentRevision: current.adjustmentRevision,
      };
    }),
  };
}

/**
 * Projection revision: a small integer per distinct geometry/crop state.
 * Identity is 0, so an unwarped photo keeps the neutral value.
 */
const projectionRevisions = new Map<string, number>();
let nextProjectionRevision = 0;

export function projectionRevisionOf(projectionKey: string | null | undefined): number {
  if (!projectionKey || projectionKey === 'identity') return 0;
  const existing = projectionRevisions.get(projectionKey);
  if (existing !== undefined) return existing;
  nextProjectionRevision += 1;
  projectionRevisions.set(projectionKey, nextProjectionRevision);
  return nextProjectionRevision;
}

export function resetProjectionRevisions(): void {
  projectionRevisions.clear();
  nextProjectionRevision = 0;
}

export function photoKeyOf(image: DecodedImage | null | undefined): string | null {
  return image ? (image.workspaceKey ?? image.sourceUrl ?? image.name ?? null) : null;
}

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
  const photoKey = photoKeyOf(image);
  const projectionKey = projection?.key ?? 'identity';
  const projectionRevision = projectionRevisionOf(projectionKey);
  // FIX-05: never project another photo's matte. When the caller passes the
  // owner and it does not match, the layer compiles as "matte missing" instead
  // of borrowing a stale alpha.
  const matteOwner =
    input.mattePhotoKey === undefined ? undefined : input.mattePhotoKey ?? null;
  const matteApplies =
    !!matteAlpha && (matteOwner === undefined || matteOwner === photoKey);
  const key = maskLayerCompileKey({
    state,
    projectionKey,
    photoKey,
    matteVersion: matteApplies ? matteVersion : 0,
    grid,
    // FIX-04: an object answer changes the compiled alpha without changing any
    // layer revision, so the solve revision is part of the cache identity.
    objectRevision: objectSolveRevision(),
    // HF-04.3: the scene labels land the same way (worker answer, no revision).
    semanticRevision: semanticSolveRevision(),
  });
  if (cache && cache.key === key) {
    recordRuntimeCacheHit();
    return { ...cache.runtime, compiled: withCurrentAdjustments(cache.runtime.compiled, state) };
  }

  const matte = matteApplies && matteAlpha
    ? projectAlphaToFrame({ width: matteWidth, height: matteHeight, data: matteAlpha }, projection)
    : null;

  const compiled = compileMaskLayers(
    state,
    {
      grid,
      map: projection ? projection.map : (point) => point,
      sourceAspect: aspect,
      subjectAlpha: matte ? { width: matte.width, height: matte.height, data: matte.data } : null,
      pixels: getMaskSourcePixels(image),
      photoKey,
      projection: projection ? projection.serial : null,
      // FIX-02 — a phone-class device keeps the lower node ceiling, which is what
      // keeps the cut's working set inside the mobile memory budget.
      nodeBudget: input.objectNodeBudget ?? (isMobileDevice() ? GRABCUT_MAX_NODES_MOBILE : GRABCUT_MAX_NODES),
    },
    {
      photoKey,
      projectionKey,
      matteVersion: matteApplies ? matteVersion : 0,
    },
  );
  const runtime: MaskLayerRuntime = {
    compiled,
    projectionKey,
    projectionRevision,
    grid,
    key,
    photoKey,
  };
  cache = { key, runtime };
  return runtime;
}

/** Adjustment-side identity for the renderer plan key (FIX-02). */
export function maskLayerAdjustmentIdentity(state: MaskLayerState): string {
  return maskAdjustmentIdentity(state);
}

/** Drops the compiled entry (photo switch, tests). */
export function resetMaskLayerRuntimeCache(): void {
  cache = null;
}
