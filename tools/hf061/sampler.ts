/**
 * HF-06.1 sampler lab: the aperture gather with candidate prefilter strategies.
 * `none` is the product baseline (point taps), the others are the candidates
 * compared in probe 2/3.
 */
import { type PsfTap } from '../../src/engine/optical/lensBlur';

export type Prefilter = 'none' | 'box4' | 'box2' | 'pyramid' | 'mip';

function sampleBilinear(src: Float32Array, w: number, h: number, u: number, v: number, out: number[]) {
  const x = Math.min(w - 1, Math.max(0, u * w - 0.5));
  const y = Math.min(h - 1, Math.max(0, v * h - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  for (let c = 0; c < 4; c++) {
    const top = src[(y0 * w + x0) * 4 + c] * (1 - fx) + src[(y0 * w + x1) * 4 + c] * fx;
    const bottom = src[(y1 * w + x0) * 4 + c] * (1 - fx) + src[(y1 * w + x1) * 4 + c] * fx;
    out[c] = top * (1 - fy) + bottom * fy;
  }
}

/** Box downsample by an integer factor (the pyramid candidate's prefilter). */
export function downsample(src: Float32Array, w: number, h: number, factor: number) {
  const outW = Math.max(1, Math.floor(w / factor));
  const outH = Math.max(1, Math.floor(h / factor));
  const out = new Float32Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let sy = 0; sy < factor; sy++) {
          for (let sx = 0; sx < factor; sx++) {
            const px = Math.min(w - 1, x * factor + sx);
            const py = Math.min(h - 1, y * factor + sy);
            sum += src[(py * w + px) * 4 + c];
          }
        }
        out[(y * outW + x) * 4 + c] = sum / (factor * factor);
      }
    }
  }
  return { data: out, width: outW, height: outH };
}

const clamp01 = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

export interface GatherOptions {
  prefilter: Prefilter;
  /** Footprint as a fraction of the equivalent cell radius (1 = full cell). */
  footprint?: number;
  /** Fixed pyramid downsample factor for candidate C. */
  pyramidFactor?: number;
  /** Upper mip level for the per-pixel `mip` candidate. */
  maxLevel?: number;
}

/** CoC-aware prefilter level: footprint = 2^level source pixels (level 0 = none). */
export function prefilterLevel(cocPx: number, tapCount: number, maxLevel = 4): number {
  const cellPx = cocPx * Math.sqrt(Math.PI / Math.max(1, tapCount));
  if (!(cellPx >= 2)) return 0;
  return Math.min(maxLevel, Math.floor(Math.log2(cellPx)));
}

/** Full box-filter pyramid, level 0 = source. */
export function buildMips(src: Float32Array, w: number, h: number, levels: number) {
  const mips = [{ data: src, width: w, height: h }];
  for (let level = 1; level <= levels; level++) {
    const prev = mips[level - 1];
    mips.push(downsample(prev.data, prev.width, prev.height, 2));
  }
  return mips;
}

/**
 * The aperture gather with the same normalization as the product (`sum/total`),
 * plus the candidate prefilter strategies. `radiusPx` is the CoC radius at this
 * resolution; taps are unit-CoC offsets.
 */
export function gather(
  src: Float32Array,
  w: number,
  h: number,
  taps: readonly PsfTap[],
  radiusPx: number,
  options: GatherOptions,
): Float32Array {
  const n = taps.length;
  const cellRadiusPx = radiusPx * Math.sqrt(Math.PI / Math.max(1, n));
  const footprint = options.footprint ?? 0.5;
  const hPx = Math.max(0, footprint * (cellRadiusPx - 1));
  const out = new Float32Array(src.length);
  const sample = [0, 0, 0, 0];
  const sample2 = [0, 0, 0, 0];
  const sample3 = [0, 0, 0, 0];
  const sample4 = [0, 0, 0, 0];
  let source = src;
  let sourceW = w;
  let sourceH = h;
  let levelScale = 1;
  let mips: { data: Float32Array; width: number; height: number }[] | null = null;
  if (options.prefilter === 'mip') {
    mips = buildMips(src, w, h, options.maxLevel ?? 4);
  }
  if (options.prefilter === 'pyramid') {
    const factor = Math.max(1, options.pyramidFactor ?? 2);
    const level = downsample(src, w, h, factor);
    source = level.data;
    sourceW = level.width;
    sourceH = level.height;
    levelScale = factor;
  }
  const dx = radiusPx / w;
  const dy = radiusPx / h;
  const hu = hPx / w;
  const hv = hPx / h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const v = (y + 0.5) / h;
      let r = 0; let g = 0; let b = 0; let total = 0;
      for (const tap of taps) {
        const su = u + tap.offset.x * dx;
        const sv = v + tap.offset.y * dy;
        let weight = tap.weight;
        if (options.prefilter === 'box4' && hPx > 0) {
          sampleBilinear(source, sourceW, sourceH, su - hu, sv - hv, sample);
          sampleBilinear(source, sourceW, sourceH, su + hu, sv - hv, sample2);
          sampleBilinear(source, sourceW, sourceH, su - hu, sv + hv, sample3);
          sampleBilinear(source, sourceW, sourceH, su + hu, sv + hv, sample4);
          sample[0] = (sample[0] + sample2[0] + sample3[0] + sample4[0]) * 0.25;
          sample[1] = (sample[1] + sample2[1] + sample3[1] + sample4[1]) * 0.25;
          sample[2] = (sample[2] + sample2[2] + sample3[2] + sample4[2]) * 0.25;
        } else if (options.prefilter === 'box2' && hPx > 0) {
          sampleBilinear(source, sourceW, sourceH, su - hu * 0.5, sv - hv * 0.5, sample);
          sampleBilinear(source, sourceW, sourceH, su + hu * 0.5, sv + hv * 0.5, sample2);
          sample[0] = (sample[0] + sample2[0]) * 0.5;
          sample[1] = (sample[1] + sample2[1]) * 0.5;
          sample[2] = (sample[2] + sample2[2]) * 0.5;
        } else if (options.prefilter === 'mip' && mips) {
          const cocPx = radiusPx;
          const level = prefilterLevel(cocPx, n, options.maxLevel ?? 4);
          const mip = mips[level];
          const local = clamp01(su);
          const localV = clamp01(sv);
          sampleBilinear(mip.data, mip.width, mip.height, local, localV, sample);
        } else {
          sampleBilinear(source, sourceW, sourceH, su, sv, sample);
        }
        r += sample[0] * weight;
        g += sample[1] * weight;
        b += sample[2] * weight;
        total += weight;
      }
      const i = (y * w + x) * 4;
      if (total > 0) {
        out[i] = r / total;
        out[i + 1] = g / total;
        out[i + 2] = b / total;
      }
      out[i + 3] = 1;
    }
  }
  void levelScale;
  return out;
}

