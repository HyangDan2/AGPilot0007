import { radialProfile } from '../hf061/metrics';

export type OuterEdgeMeasurement =
  | { status: 'valid'; plateau: number; r90: number; r10: number; width: number }
  | { status: 'invalid'; reason: 'dark-core' | 'missing-crossing'; plateau: number };

/** Diagnostic only. The official center-normalized integer widths stay in the report. */
export function outerEdge(
  image: Float32Array, width: number, height: number, cx: number, cy: number, radius: number,
): OuterEdgeMeasurement {
  const profile = radialProfile(image, width, height, cx, cy, Math.ceil(2 * radius));
  // Use the central half-radius, which lies inside even a 5-blade aperture.
  const core = Array.from(profile.slice(0, Math.floor(radius / 2) + 1)).sort((a, b) => a - b);
  const plateau = core[Math.floor(core.length / 2)];
  if (!(plateau > 0) || !Number.isFinite(plateau)) return { status: 'invalid', reason: 'dark-core', plateau };
  const crossing = (threshold: number) => {
    if (profile[profile.length - 1] >= threshold) return undefined;
    // The first rising crossing from the exterior cannot select an inner dip.
    for (let index = profile.length - 2; index >= 0; index--) {
      const inner = profile[index];
      const outer = profile[index + 1];
      if (inner >= threshold && outer < threshold) return index + (inner - threshold) / (inner - outer);
    }
    return undefined;
  };
  const r10 = crossing(0.1 * plateau);
  const r90 = crossing(0.9 * plateau);
  if (r10 === undefined || r90 === undefined || r10 < r90) {
    return { status: 'invalid', reason: 'missing-crossing', plateau };
  }
  return { status: 'valid', plateau, r90, r10, width: r10 - r90 };
}
