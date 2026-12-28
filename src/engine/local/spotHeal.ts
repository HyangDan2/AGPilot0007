/**
 * Non-destructive Spot Heal & Clone Engine (CPU reference & auto-source finder).
 *
 * All coordinates are stored in 0..1 source Normalized Image Space (NIS),
 * x to the right and y down, so spots stay locked across crop, rotation,
 * and Guided Upright geometry transforms.
 */

export type SpotHealMode = 'heal' | 'clone';

export interface SpotHealPoint {
  x: number;
  y: number;
}

export interface SpotHealEntry {
  id: string;
  mode: SpotHealMode;
  target: SpotHealPoint;
  source: SpotHealPoint;
  /** Radius as a fraction of the image short side, in [0.002, 0.25]. */
  radius: number;
  /** Edge softness in [0, 1]. */
  feather: number;
  /** Blend opacity in [0, 1]. */
  opacity: number;
  enabled: boolean;
}

export interface SpotHealState {
  enabled: boolean;
  spots: SpotHealEntry[];
}

export const MAX_SPOT_HEALS = 64;
export const MIN_SPOT_HEAL_RADIUS = 0.002;
export const MAX_SPOT_HEAL_RADIUS = 0.25;
export const DEFAULT_SPOT_HEAL_RADIUS = 0.03;
export const DEFAULT_SPOT_HEAL_FEATHER = 0.4;
export const DEFAULT_SPOT_HEAL_OPACITY = 1;

export const EMPTY_SPOT_HEAL_STATE: SpotHealState = Object.freeze({
  enabled: false,
  spots: Object.freeze([]) as unknown as SpotHealEntry[],
});

const AUTO_SOURCE_RING_COUNT = 8;
const AUTO_SOURCE_RING_MULTIPLIER = 2.4;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function clampOrDefault(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalizePoint(value: unknown, fallback: SpotHealPoint): SpotHealPoint {
  if (!isPlainObject(value)) return { x: fallback.x, y: fallback.y };
  return {
    x: clampOrDefault(value.x, 0, 1, fallback.x),
    y: clampOrDefault(value.y, 0, 1, fallback.y),
  };
}

function assertFiniteRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function assertPoint(value: unknown, label: string): SpotHealPoint {
  if (!isPlainObject(value)) {
    throw new Error(`Invalid ${label}`);
  }
  const x = assertFiniteRange(value.x, 0, 1, `${label}.x`);
  const y = assertFiniteRange(value.y, 0, 1, `${label}.y`);
  return { x, y };
}

/**
 * Normalize and clamp an untrusted/partial SpotHealState into a valid state.
 */
export function normalizeSpotHealState(
  input?: Partial<SpotHealState> | null,
): SpotHealState {
  if (!isPlainObject(input)) {
    return { enabled: false, spots: [] };
  }

  const enabled = input.enabled === true;
  const spots: SpotHealEntry[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(input.spots)) {
    for (let i = 0; i < input.spots.length && spots.length < MAX_SPOT_HEALS; i++) {
      const raw = input.spots[i];
      if (!isPlainObject(raw)) continue;

      let id =
        typeof raw.id === 'string' && raw.id.trim().length > 0
          ? raw.id.trim()
          : `spot-${spots.length + 1}`;
      if (seenIds.has(id)) {
        let suffix = 2;
        while (seenIds.has(`${id}-${suffix}`)) suffix++;
        id = `${id}-${suffix}`;
      }
      seenIds.add(id);

      const mode: SpotHealMode = raw.mode === 'clone' ? 'clone' : 'heal';
      const target = normalizePoint(raw.target, { x: 0.5, y: 0.5 });
      const source = normalizePoint(raw.source, target);
      const radius = clampOrDefault(
        raw.radius,
        MIN_SPOT_HEAL_RADIUS,
        MAX_SPOT_HEAL_RADIUS,
        DEFAULT_SPOT_HEAL_RADIUS,
      );
      const feather = clampOrDefault(raw.feather, 0, 1, DEFAULT_SPOT_HEAL_FEATHER);
      const opacity = clampOrDefault(raw.opacity, 0, 1, DEFAULT_SPOT_HEAL_OPACITY);
      const spotEnabled = raw.enabled !== false;

      spots.push({
        id,
        mode,
        target,
        source,
        radius,
        feather,
        opacity,
        enabled: spotEnabled,
      });
    }
  }

  return { enabled, spots };
}

/**
 * Strict validation for recipes and persisted payloads.
 * Throws an Error on any malformed, non-finite, or out-of-range field.
 */
export function validateSpotHealState(input: unknown): asserts input is SpotHealState {
  if (!isPlainObject(input)) {
    throw new Error('Invalid spotHeal state');
  }
  if (typeof input.enabled !== 'boolean') {
    throw new Error('Invalid spotHeal.enabled');
  }
  if (!Array.isArray(input.spots)) {
    throw new Error('Invalid spotHeal.spots');
  }
  if (input.spots.length > MAX_SPOT_HEALS) {
    throw new Error(`spotHeal.spots exceeds maximum of ${MAX_SPOT_HEALS}`);
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < input.spots.length; i++) {
    const spot = input.spots[i];
    const prefix = `spotHeal.spots[${i}]`;
    if (!isPlainObject(spot)) {
      throw new Error(`Invalid ${prefix}`);
    }
    if (typeof spot.id !== 'string' || spot.id.trim().length === 0) {
      throw new Error(`Invalid ${prefix}.id`);
    }
    if (seenIds.has(spot.id)) {
      throw new Error(`Duplicate ${prefix}.id`);
    }
    seenIds.add(spot.id);

    if (spot.mode !== 'heal' && spot.mode !== 'clone') {
      throw new Error(`Invalid ${prefix}.mode`);
    }
    assertPoint(spot.target, `${prefix}.target`);
    assertPoint(spot.source, `${prefix}.source`);
    assertFiniteRange(
      spot.radius,
      MIN_SPOT_HEAL_RADIUS,
      MAX_SPOT_HEAL_RADIUS,
      `${prefix}.radius`,
    );
    assertFiniteRange(spot.feather, 0, 1, `${prefix}.feather`);
    assertFiniteRange(spot.opacity, 0, 1, `${prefix}.opacity`);
    if (typeof spot.enabled !== 'boolean') {
      throw new Error(`Invalid ${prefix}.enabled`);
    }
  }
}

/**
 * Returns true when spot healing is enabled and has at least one active, visible spot.
 */
export function isSpotHealActive(state?: SpotHealState | null): boolean {
  if (!state || !state.enabled || !Array.isArray(state.spots) || state.spots.length === 0) {
    return false;
  }
  return state.spots.some(
    (spot) =>
      spot.enabled &&
      Number.isFinite(spot.opacity) &&
      spot.opacity > 0 &&
      Number.isFinite(spot.radius) &&
      spot.radius >= MIN_SPOT_HEAL_RADIUS,
  );
}

function sampleBilinearRgb(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  fx: number,
  fy: number,
): [number, number, number] {
  const cx = clamp(fx, 0, width - 1);
  const cy = clamp(fy, 0, height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = cx - x0;
  const ty = cy - y0;

  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  const r = rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11;
  const g =
    rgba[i00 + 1] * w00 +
    rgba[i10 + 1] * w10 +
    rgba[i01 + 1] * w01 +
    rgba[i11 + 1] * w11;
  const b =
    rgba[i00 + 2] * w00 +
    rgba[i10 + 2] * w10 +
    rgba[i01 + 2] * w01 +
    rgba[i11 + 2] * w11;

  return [r, g, b];
}

function computeTargetSurroundMean(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusPx: number,
): [number, number, number] {
  const outerPx = Math.max(radiusPx + 2, radiusPx * 1.45);
  const innerSq = radiusPx * radiusPx;
  const outerSq = outerPx * outerPx;

  const minX = Math.max(0, Math.floor(cx - outerPx));
  const maxX = Math.min(width - 1, Math.ceil(cx + outerPx));
  const minY = Math.max(0, Math.floor(cy - outerPx));
  const maxY = Math.min(height - 1, Math.ceil(cy + outerPx));

  const step = Math.max(1, Math.floor(outerPx / 16));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let y = minY; y <= maxY; y += step) {
    const dy = y - cy;
    const dySq = dy * dy;
    for (let x = minX; x <= maxX; x += step) {
      const dx = x - cx;
      const distSq = dx * dx + dySq;
      if (distSq > innerSq && distSq <= outerSq) {
        const idx = (y * width + x) * 4;
        sumR += rgba[idx];
        sumG += rgba[idx + 1];
        sumB += rgba[idx + 2];
        count++;
      }
    }
  }

  if (count === 0) {
    return sampleBilinearRgb(rgba, width, height, cx, cy);
  }
  return [sumR / count, sumG / count, sumB / count];
}

function computeDiskStats(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radiusPx: number,
): { mean: [number, number, number]; variance: number } {
  const rSq = radiusPx * radiusPx;
  const minX = Math.max(0, Math.floor(cx - radiusPx));
  const maxX = Math.min(width - 1, Math.ceil(cx + radiusPx));
  const minY = Math.max(0, Math.floor(cy - radiusPx));
  const maxY = Math.min(height - 1, Math.ceil(cy + radiusPx));

  const step = Math.max(1, Math.floor(radiusPx / 8));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumR2 = 0;
  let sumG2 = 0;
  let sumB2 = 0;
  let count = 0;

  for (let y = minY; y <= maxY; y += step) {
    const dy = y - cy;
    const dySq = dy * dy;
    for (let x = minX; x <= maxX; x += step) {
      const dx = x - cx;
      if (dx * dx + dySq <= rSq) {
        const idx = (y * width + x) * 4;
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        sumR += r;
        sumG += g;
        sumB += b;
        sumR2 += r * r;
        sumG2 += g * g;
        sumB2 += b * b;
        count++;
      }
    }
  }

  if (count === 0) {
    const rgb = sampleBilinearRgb(rgba, width, height, cx, cy);
    return { mean: rgb, variance: 0 };
  }

  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const varR = Math.max(0, sumR2 / count - meanR * meanR);
  const varG = Math.max(0, sumG2 / count - meanG * meanG);
  const varB = Math.max(0, sumB2 / count - meanB * meanB);

  return {
    mean: [meanR, meanG, meanB],
    variance: varR + varG + varB,
  };
}

/**
 * Searches 8 candidate ring offsets around `target` (at `2.4 * radius`)
 * and picks the in-bounds candidate with the lowest local variance and
 * boundary mismatch against the target surround.
 */
export function findAutoHealSource(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  target: SpotHealPoint,
  radius: number,
): SpotHealPoint {
  const safeTarget: SpotHealPoint = {
    x: clamp(target.x, 0, 1),
    y: clamp(target.y, 0, 1),
  };

  if (width <= 1 || height <= 1 || rgba.length < width * height * 4) {
    return safeTarget;
  }

  const clampedRadius = clamp(radius, MIN_SPOT_HEAL_RADIUS, MAX_SPOT_HEAL_RADIUS);
  const shortSide = Math.min(width, height);
  const radiusPx = Math.max(1, clampedRadius * shortSide);
  const ringDistPx = AUTO_SOURCE_RING_MULTIPLIER * clampedRadius * shortSide;

  const tx = safeTarget.x * (width - 1);
  const ty = safeTarget.y * (height - 1);
  const [surR, surG, surB] = computeTargetSurroundMean(rgba, width, height, tx, ty, radiusPx);

  interface Candidate {
    cx: number;
    cy: number;
    fullInBounds: boolean;
    centerInBounds: boolean;
  }

  const candidates: Candidate[] = [];
  for (let k = 0; k < AUTO_SOURCE_RING_COUNT; k++) {
    const angle = (k * 2 * Math.PI) / AUTO_SOURCE_RING_COUNT;
    const cx = tx + Math.cos(angle) * ringDistPx;
    const cy = ty + Math.sin(angle) * ringDistPx;
    const fullInBounds =
      cx >= radiusPx &&
      cx <= width - 1 - radiusPx &&
      cy >= radiusPx &&
      cy <= height - 1 - radiusPx;
    const centerInBounds = cx >= 0 && cx <= width - 1 && cy >= 0 && cy <= height - 1;
    candidates.push({ cx, cy, fullInBounds, centerInBounds });
  }

  const fullPool = candidates.filter((c) => c.fullInBounds);
  const centerPool = candidates.filter((c) => c.centerInBounds);
  const pool =
    fullPool.length > 0
      ? fullPool
      : centerPool.length > 0
        ? centerPool
        : candidates.map((c) => ({
            ...c,
            cx: clamp(c.cx, 0, width - 1),
            cy: clamp(c.cy, 0, height - 1),
          }));

  let best = pool[0];
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of pool) {
    const stats = computeDiskStats(rgba, width, height, candidate.cx, candidate.cy, radiusPx);
    const dr = stats.mean[0] - surR;
    const dg = stats.mean[1] - surG;
    const db = stats.mean[2] - surB;
    const boundaryMismatch = dr * dr + dg * dg + db * db;
    const score = stats.variance + boundaryMismatch;

    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return {
    x: clamp(best.cx / (width - 1), 0, 1),
    y: clamp(best.cy / (height - 1), 0, 1),
  };
}

function smoothstep01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

/**
 * Pure CPU spot heal & clone pass.
 * Returns a new Uint8ClampedArray; returns an unchanged copy when inactive.
 */
export function applySpotHealsCpu(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  state: SpotHealState,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba);

  if (
    !isSpotHealActive(state) ||
    width <= 0 ||
    height <= 0 ||
    rgba.length < width * height * 4
  ) {
    return out;
  }

  const shortSide = Math.min(width, height);
  const maxCoordX = Math.max(0, width - 1);
  const maxCoordY = Math.max(0, height - 1);

  for (const spot of state.spots) {
    if (!spot.enabled) continue;
    const opacity = clamp(spot.opacity, 0, 1);
    if (opacity <= 0) continue;
    if (!Number.isFinite(spot.radius) || spot.radius < MIN_SPOT_HEAL_RADIUS) continue;

    const clampedRadius = clamp(spot.radius, MIN_SPOT_HEAL_RADIUS, MAX_SPOT_HEAL_RADIUS);
    const radiusPx = Math.max(1, clampedRadius * shortSide);
    const feather = clamp(spot.feather, 0, 1);
    const innerRatio = 1 - feather;

    const tx = clamp(spot.target.x, 0, 1) * maxCoordX;
    const ty = clamp(spot.target.y, 0, 1) * maxCoordY;
    const sx = clamp(spot.source.x, 0, 1) * maxCoordX;
    const sy = clamp(spot.source.y, 0, 1) * maxCoordY;

    const minX = Math.max(0, Math.floor(tx - radiusPx));
    const maxX = Math.min(maxCoordX, Math.ceil(tx + radiusPx));
    const minY = Math.max(0, Math.floor(ty - radiusPx));
    const maxY = Math.min(maxCoordY, Math.ceil(ty + radiusPx));

    // Snapshot before writing if source and target regions could overlap.
    const boxesOverlap =
      Math.abs(sx - tx) <= radiusPx * 2 + 2 && Math.abs(sy - ty) <= radiusPx * 2 + 2;
    const readBuf = boxesOverlap ? new Uint8ClampedArray(out) : out;

    let deltaR = 0;
    let deltaG = 0;
    let deltaB = 0;

    if (spot.mode === 'heal') {
      const targetSurround = computeTargetSurroundMean(readBuf, width, height, tx, ty, radiusPx);
      const sourceStats = computeDiskStats(readBuf, width, height, sx, sy, radiusPx);
      deltaR = targetSurround[0] - sourceStats.mean[0];
      deltaG = targetSurround[1] - sourceStats.mean[1];
      deltaB = targetSurround[2] - sourceStats.mean[2];
    }

    for (let y = minY; y <= maxY; y++) {
      const dy = y - ty;
      for (let x = minX; x <= maxX; x++) {
        const dx = x - tx;
        const dist = Math.hypot(dx, dy);
        if (dist >= radiusPx) continue;

        const rNorm = dist / radiusPx;
        let mask: number;
        if (rNorm <= innerRatio || feather <= 0) {
          mask = 1;
        } else {
          const t = (rNorm - innerRatio) / feather;
          mask = 1 - smoothstep01(t);
        }

        const alpha = mask * opacity;
        if (alpha <= 0) continue;

        const [srcR, srcG, srcB] = sampleBilinearRgb(readBuf, width, height, sx + dx, sy + dy);
        const patchR = spot.mode === 'heal' ? clamp(srcR + deltaR, 0, 255) : srcR;
        const patchG = spot.mode === 'heal' ? clamp(srcG + deltaG, 0, 255) : srcG;
        const patchB = spot.mode === 'heal' ? clamp(srcB + deltaB, 0, 255) : srcB;

        const idx = (y * width + x) * 4;
        const invAlpha = 1 - alpha;
        out[idx] = Math.round(clamp(patchR * alpha + out[idx] * invAlpha, 0, 255));
        out[idx + 1] = Math.round(clamp(patchG * alpha + out[idx + 1] * invAlpha, 0, 255));
        out[idx + 2] = Math.round(clamp(patchB * alpha + out[idx + 2] * invAlpha, 0, 255));
      }
    }
  }

  return out;
}
