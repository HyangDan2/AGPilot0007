/**
 * WO-HF-03 · WO-04 — let the AI metadata follow the warp.
 *
 * The subject matte and the depth field are produced on the photo as captured,
 * so they are stored in *source* NIS. The lens stage, however, evaluates them in
 * the frame it renders — and that frame is the corrected one whenever geometry
 * or the guided warp is active. Handing the lens stage a source-space matte and
 * a corrected photo is exactly the "boundary coordinates drift" case the work
 * order's case D asks about: the blur keeps a subject-shaped hole where the
 * subject used to be.
 *
 * So the matte and the depth field are resampled into the output frame through
 * the same inverse chain the pixels go through (`output → crop/rotate →
 * optical → source`). Nothing about the models, the CoC curve or the PSF engine
 * changes: only the coordinates their outputs are read at. No inference is
 * re-run, and an unwarped photo returns the original buffers by identity, so the
 * byte-equal path is untouched.
 */
import type { GeometryTransform } from '../contracts/geometry';
import { geometryToSource } from '../contracts/geometryMappings';
import type { OpticalTransform } from '../contracts/optical';
import { applyOpticalHomography } from '../contracts/optical';
import { geometryIsIdentity } from '../contracts/geometry';
import { opticalIsIdentity } from '../optical/transform';
import { normalizeOpticalTransform } from '../optical/transform';
import type { AlphaMatte } from '../optical/alphaMatte';
import type { DepthField } from '../optical/depthInference';

export interface FrameProjection {
  /** Output NIS → source NIS, exactly what the source stage samples with. */
  map: (point: { x: number; y: number }) => { x: number; y: number };
  /** Stable key for caching: the matrix and framing, not the buffers. */
  key: string;
  /**
   * WO-HF-04.2.1 · FIX-04 — the same map as plain numbers, for the mask worker.
   * A function cannot cross a `postMessage` boundary, so the worker rebuilds the
   * identical chain from these fields (`buildProjectionMap`).
   */
  serial: {
    aspect: number;
    framing: GeometryTransform;
    homography: number[] | null;
  };
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export function frameProjection(
  geometry: GeometryTransform | null | undefined,
  optical: OpticalTransform | null | undefined,
  sourceAspect: number,
): FrameProjection | null {
  const normalizedGeometry = geometry ?? null;
  const normalizedOptical = optical ? normalizeOpticalTransform(optical) : null;
  const geometryActive = !!normalizedGeometry && !geometryIsIdentity(normalizedGeometry);
  const opticalActive = !!normalizedOptical && !opticalIsIdentity(normalizedOptical);
  if (!geometryActive && !opticalActive) return null;
  const matrix = normalizedOptical && opticalActive ? normalizedOptical.homography : null;
  const key = JSON.stringify({
    version: 1,
    aspect: sourceAspect,
    geometry: normalizedGeometry && geometryActive
      ? [
          normalizedGeometry.rotation,
          normalizedGeometry.straighten,
          normalizedGeometry.flipHorizontal ? 1 : 0,
          normalizedGeometry.flipVertical ? 1 : 0,
          normalizedGeometry.crop
            ? [
                normalizedGeometry.crop.x,
                normalizedGeometry.crop.y,
                normalizedGeometry.crop.width,
                normalizedGeometry.crop.height,
              ]
            : null,
        ]
      : null,
    optical: matrix ? [...matrix] : null,
  });
  const framing: GeometryTransform = normalizedGeometry ?? {
    rotation: 0,
    straighten: 0,
    flipHorizontal: false,
    flipVertical: false,
    crop: null,
  };
  return {
    key,
    map: (point) => {
      const corrected = geometryToSource(point, framing, sourceAspect);
      return matrix ? applyOpticalHomography(matrix, corrected) : corrected;
    },
    serial: {
      aspect: sourceAspect,
      framing: framing.crop
        ? {
            rotation: framing.rotation,
            straighten: framing.straighten,
            flipHorizontal: framing.flipHorizontal,
            flipVertical: framing.flipVertical,
            crop: {
              x: framing.crop.x,
              y: framing.crop.y,
              width: framing.crop.width,
              height: framing.crop.height,
            },
          }
        : {
            rotation: framing.rotation,
            straighten: framing.straighten,
            flipHorizontal: framing.flipHorizontal,
            flipVertical: framing.flipVertical,
            crop: null,
          },
      homography: matrix ? [...matrix] : null,
    },
  };
}

function sampleBilinear(
  data: Uint8Array | Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number {
  const x = Math.min(width - 1, Math.max(0, u * width - 0.5));
  const y = Math.min(height - 1, Math.max(0, v * height - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = data[y0 * width + x0] * (1 - fx) + data[y0 * width + x1] * fx;
  const bottom = data[y1 * width + x0] * (1 - fx) + data[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

interface ProjectionCacheEntry<T> {
  key: string;
  source: unknown;
  result: T;
}

let alphaCache: ProjectionCacheEntry<AlphaMatte> | null = null;
let depthCache: ProjectionCacheEntry<DepthField> | null = null;

/**
 * Resamples the subject matte into the output frame. Returns the input object
 * itself when nothing is warped, so downstream identity/caching checks keep
 * working.
 */
export function projectAlphaToFrame(alpha: AlphaMatte | null, projection: FrameProjection | null): AlphaMatte | null {
  if (!alpha || !projection) return alpha;
  if (alphaCache && alphaCache.key === projection.key && alphaCache.source === alpha.data) {
    return alphaCache.result;
  }
  const { width, height } = alpha;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const source = projection.map({ x: u, y: v });
      const su = clamp01(source.x);
      const sv = clamp01(source.y);
      data[y * width + x] = Math.round(sampleBilinear(alpha.data, width, height, su, sv));
    }
  }
  const result: AlphaMatte = { width, height, data };
  alphaCache = { key: projection.key, source: alpha.data, result };
  return result;
}

/** Resamples the relative depth field into the output frame the same way. */
export function projectDepthToFrame(depth: DepthField | null, projection: FrameProjection | null): DepthField | null {
  if (!depth || !projection) return depth;
  if (depthCache && depthCache.key === projection.key && depthCache.source === depth.data) {
    return depthCache.result;
  }
  const { width, height } = depth;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const source = projection.map({ x: u, y: v });
      data[y * width + x] = sampleBilinear(depth.data, width, height, clamp01(source.x), clamp01(source.y));
    }
  }
  const result: DepthField = { width, height, data };
  depthCache = { key: projection.key, source: depth.data, result };
  return result;
}

/** Test hook: drop the one-entry projection caches. */
export function resetFrameProjectionCache(): void {
  alphaCache = null;
  depthCache = null;
}
