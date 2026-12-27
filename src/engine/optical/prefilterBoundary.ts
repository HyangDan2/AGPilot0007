import type { LensBlurPlan } from '../contracts/lensBlur';

/**
 * Chebyshev distance to a guide discontinuity, in guide texels. Both cells
 * adjoining an edge are marked. The renderer uses a conservative square
 * support when selecting a scene mip at each tap.
 */
export function prefilterBoundaryDistance(
  plan: LensBlurPlan,
  width: number,
  height: number,
): Uint8Array | null {
  let hasBoundary = false;
  const distance = new Uint8Array(width * height).fill(255);
  const { alpha } = plan;
  const depth = plan.relativeDepth ?? plan.depth;
  const [left, bottom, right, top] = plan.alphaRect ?? [0, 0, 1, 1];
  const matteX = Int32Array.from({ length: width }, (_, x) =>
    Math.min((alpha?.width ?? 1) - 1, Math.floor((left + (x + 0.5) / width * (right - left)) * (alpha?.width ?? 1))));
  const depthX = Int32Array.from({ length: width }, (_, x) => Math.floor((x + 0.5) * plan.width / width));
  const cutoff = Math.max(0.015, plan.guardBand * 0.25);
  const compareDepth = depth && (plan.depthMode === 'depth' || plan.guardStrength > 0);
  const depthAt = (x: number, y: number) => depth![Math.floor((y + 0.5) * plan.height / height) * plan.width + depthX[x]];
  const matteAt = (x: number, y: number) => {
    const row = Math.min(alpha!.height - 1, Math.floor((1 - top + (y + 0.5) / height * (top - bottom)) * alpha!.height));
    return alpha!.data[row * alpha!.width + matteX[x]];
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const mask = alpha ? matteAt(x, y) : 0;
      if (mask > 5 && mask < 250) {
        distance[i] = 0;
        hasBoundary = true;
      }
      if (x > 0 && ((alpha && Math.abs(mask - matteAt(x - 1, y)) > 5) ||
          (compareDepth && Math.abs(depthAt(x, y) - depthAt(x - 1, y)) > cutoff))) {
        distance[i] = distance[i - 1] = 0;
        hasBoundary = true;
      }
      if (y > 0 && ((alpha && Math.abs(mask - matteAt(x, y - 1)) > 5) ||
          (compareDepth && Math.abs(depthAt(x, y) - depthAt(x, y - 1)) > cutoff))) {
        distance[i] = distance[i - width] = 0;
        hasBoundary = true;
      }
    }
  }

  if (!hasBoundary) return null;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const above = y > 0 ? i - width : -1;
      distance[i] = 1 + Math.min(distance[i] - 1, x > 0 ? distance[i - 1] : 255,
        above >= 0 ? distance[above] : 255,
        above >= 0 && x > 0 ? distance[above - 1] : 255,
        above >= 0 && x + 1 < width ? distance[above + 1] : 255);
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      const below = y + 1 < height ? i + width : -1;
      distance[i] = 1 + Math.min(distance[i] - 1, x + 1 < width ? distance[i + 1] : 255,
        below >= 0 ? distance[below] : 255,
        below >= 0 && x > 0 ? distance[below - 1] : 255,
        below >= 0 && x + 1 < width ? distance[below + 1] : 255);
    }
  }
  return distance;
}
