import { apertureRadius, type Aperture } from './aperture';

// Frozen before any candidate comparison. The official G06/G07 functions are
// called separately; these diagnostics cannot amend their historical verdict.
export const DIAGNOSTIC = Object.freeze({
  directions: 64,
  radialStep: 0.125,
  interiorFractions: [0.2, 0.35, 0.5, 0.65] as const,
  voidFraction: 0.1,
  maximumRadius: 1.8,
  minimumReferenceEdge: 0.125,
});

function bilinear(pixels: Float64Array, size: number, x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  const dx = x - ix, dy = y - iy;
  const sample = (x: number, y: number) => x >= 0 && x < size && y >= 0 && y < size ? pixels[y * size + x] : 0;
  return (sample(ix, iy) * (1 - dx) + sample(ix + 1, iy) * dx) * (1 - dy) +
    (sample(ix, iy + 1) * (1 - dx) + sample(ix + 1, iy + 1) * dx) * dy;
}

function crossings(values: number[], threshold: number, step: number): number[] {
  const found = [];
  for (let i = values.length - 2; i >= 0; i--) {
    if (values[i] >= threshold && values[i + 1] < threshold) {
      found.push((i + (values[i] - threshold) / (values[i] - values[i + 1])) * step);
    }
  }
  return found;
}

export function directionalProfiles(pixels: Float64Array, size: number, aperture: Aperture) {
  const { center } = aperture;
  return Array.from({ length: DIAGNOSTIC.directions }, (_, i) => {
    const angle = 2 * Math.PI * i / DIAGNOSTIC.directions;
    const radius = apertureRadius(aperture, angle);
    const x = Math.cos(angle), y = Math.sin(angle);
    const values = Array.from({ length: Math.ceil(radius * DIAGNOSTIC.maximumRadius / DIAGNOSTIC.radialStep) + 1 }, (_, i) =>
      bilinear(pixels, size, center.x + x * i * DIAGNOSTIC.radialStep, center.y + y * i * DIAGNOSTIC.radialStep));
    return { angle, x, y, radius, values };
  });
}

export function diagnose(
  pixels: Float64Array, size: number, aperture: Aperture,
): {
  diameter: number; peak: number; energy: number; outsideEnergy: number;
  interiorCV: number | null; interiorVoid: number | null; meanExtent: number | null;
  invalidDirections: number; haloDirections: number; centerHole: boolean;
  edges: Array<number | null>;
} {
  const { center } = aperture;
  const directions = directionalProfiles(pixels, size, aperture);
  const core = directions.flatMap(({ x, y, radius }) => DIAGNOSTIC.interiorFractions.map(f =>
    bilinear(pixels, size, center.x + x * radius * f, center.y + y * radius * f)));
  const sorted = [...core].sort((a, b) => a - b);
  const plateau = sorted[sorted.length >> 1];
  const centerHole = plateau > 0 && bilinear(pixels, size, center.x, center.y) < plateau * DIAGNOSTIC.voidFraction;
  const coreMean = core.reduce((a, b) => a + b, 0) / core.length;
  let haloDirections = 0, totalExtent = 0, validExtent = 0;
  const edges = directions.map(direction => {
    const samples = direction.values;
    const end = (samples.length - 1) * DIAGNOSTIC.radialStep;
    const x = center.x + direction.x * end, y = center.y + direction.y * end;
    const complete = x >= 0 && y >= 0 && x <= size - 1 && y <= size - 1;
    if (!complete || !(plateau > 0) || centerHole || samples.at(-1)! >= 0.1 * plateau) return null;
    const low = crossings(samples, 0.1 * plateau, DIAGNOSTIC.radialStep);
    const high = crossings(samples, 0.9 * plateau, DIAGNOSTIC.radialStep);
    const extent = direction.radius;
    // A second disconnected above-threshold component outside the aperture
    // is reported as a halo and prevents that ray being used as an edge.
    if (low.length) {
      let inner = Math.floor(low[0] / DIAGNOSTIC.radialStep);
      while (inner > 0 && samples[inner] >= 0.1 * plateau) inner--;
      if (inner * DIAGNOSTIC.radialStep > extent + 1) {
        haloDirections++;
        return null;
      }
    }
    if (!low.length || !high.length || high[0] > low[0]) return null;
    totalExtent += (low[0] + high[0]) / (2 * extent);
    validExtent++;
    return low[0] - high[0];
  });
  let energy = 0, outsideEnergy = 0, peak = 0, area = 0;
  for (let i = 0; i < pixels.length; i++) {
    const value = pixels[i];
    const x = i % size - center.x, y = Math.floor(i / size) - center.y;
    peak = Math.max(peak, value);
    energy += value;
    if (Math.hypot(x, y) > apertureRadius(aperture, Math.atan2(y, x))) outsideEnergy += value;
    if (plateau > 0 && value >= 0.5 * plateau) area++;
  }
  return {
    diameter: 2 * Math.sqrt(area / Math.PI), peak, energy, outsideEnergy,
    interiorCV: coreMean > 0 ? Math.sqrt(core.reduce((sum, value) => sum + (value - coreMean) ** 2, 0) / core.length) / coreMean : null,
    interiorVoid: plateau > 0 ? core.filter(value => value < DIAGNOSTIC.voidFraction * plateau).length / core.length : null,
    meanExtent: validExtent ? totalExtent / validExtent : null,
    invalidDirections: edges.filter(edge => edge === null).length, haloDirections, centerHole, edges,
  };
}

export function compareEdges(candidate: ReturnType<typeof diagnose>, reference: ReturnType<typeof diagnose>) {
  const ratios = candidate.edges.flatMap((edge, index) => {
    const base = reference.edges[index];
    return edge !== null && base !== null && base >= DIAGNOSTIC.minimumReferenceEdge ? [100 * (edge / base - 1)] : [];
  });
  return {
    status: ratios.length === DIAGNOSTIC.directions ? 'valid' : 'invalid',
    validDirections: ratios.length,
    maximumIncrease: ratios.length ? Math.max(...ratios) : null,
  };
}
