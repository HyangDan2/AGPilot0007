import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { area, apertureRadius, apertureVertices, bounds, clipRectangle, rasterize, rectangle, sampledAperture,
  stripeSupports, voronoi, type Aperture, type Support } from './aperture';
import { compareEdges, diagnose, directionalProfiles, DIAGNOSTIC } from './geometryDiagnostics';
import { bokehDiameter, bokehEdgeWidth } from '../hf061/metrics';
import { convolveFft, denseApertureKernel } from '../hf061/reference';
import { encodePng, sheet, type RgbaImage } from '../hf061/png';

const output = resolve(process.env.HF0613_OUT ?? '.private/hf-06-1-3/optical');
mkdirSync(output, { recursive: true });

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const fixtures = [0, 5, 6, 8, 9].flatMap(blades => [14, 26, 48].flatMap(radius =>
  [0, Math.PI / 9].flatMap(rotation => [[0, 0], [0.25, -0.375]].map(phase => ({ blades, radius, rotation, phase })))));
const candidates = [
  { id: 'clipped-cells-oracle', treatment: 'exact clipped integration, no bounded GPU operator implemented' },
  { id: 'voronoi-rectangles', treatment: 'clipped cell area assigned to each actual axis-aligned support' },
  { id: 'strips-uniform', treatment: 'area-weighted midpoint rectangles' },
  { id: 'strips-rim', treatment: 'denser strips near vertical rim, coarser center, fixed four-corner cost' },
] as const;

function gaussianSites(a: Aperture, count: number) {
  return Array.from({ length: count }, (_, i) => {
    const angle = a.rotation + i * GOLDEN_ANGLE;
    const r = apertureRadius(a, angle) * Math.sqrt((i + 0.5) / count);
    return { x: a.center.x + r * Math.cos(angle), y: a.center.y + r * Math.sin(angle) };
  });
}

/** Frozen rejection sampling at 128/256 effective taps, bilinear impulse response. */
function highSample(a: Aperture, size: number, count: number) {
  for (let budget = count; budget < count * 2; budget++) {
    const pixels = new Float64Array(size * size);
    let samples = 0;
    for (let i = 0; i < budget && samples < count; i++) {
      const angle = i * GOLDEN_ANGLE;
      const radius = a.radius * Math.sqrt((i + 0.5) / budget);
      if (radius > apertureRadius(a, angle)) continue;
      samples++;
      const x = a.center.x + radius * Math.cos(angle);
      const y = a.center.y + radius * Math.sin(angle);
      const ix = Math.floor(x), iy = Math.floor(y);
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        pixels[(iy + dy) * size + ix + dx] += (1 - Math.abs(x - ix - dx)) * (1 - Math.abs(y - iy - dy)) / count;
      }
    }
    if (samples === count) return pixels;
  }
  throw new Error('Unable to construct the high-sample R2 kernel');
}

function summary(pixels: Float64Array, size: number, aperture: Aperture) {
  const out = new Float32Array(pixels.length * 4);
  pixels.forEach((v, i) => out.fill(v, i * 4, i * 4 + 3));
  const cx = Math.floor(aperture.center.x), cy = Math.floor(aperture.center.y);
  return { ...diagnose(pixels, size, aperture),
    legacyDiameter: bokehDiameter(out, size, size, cx, cy),
    legacyEdge: bokehEdgeWidth(out, size, size, cx, cy) };
}

const l1 = (a: Float64Array, b: ArrayLike<number>) => a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0);
const rows = [];
const referenceConvergence = [];
const textureRows = [];
const galleryRows = [];
let textureFixtureCount = 0;

function heatmap(values: Float64Array, size: number, peak: number): RgbaImage {
  const data = new Uint8Array(size * size * 4).fill(255);
  for (let i = 0; i < values.length; i++) {
    const intensity = Math.max(0, Math.min(1, values[i] / peak));
    data[i * 4] = Math.round(255 * intensity);
    data[i * 4 + 1] = Math.round(210 * intensity ** 0.65);
    data[i * 4 + 2] = Math.round(136 * intensity ** 0.4);
  }
  return { width: size, height: size, data };
}

for (const fixture of fixtures) {
  const size = 2 * Math.ceil(fixture.radius * 1.8 + 2) + 1;
  const middle = size >> 1;
  const a: Aperture = { ...fixture, center: { x: middle + fixture.phase[0], y: middle + fixture.phase[1] } };
  const polygon = apertureVertices(a);
  const exact = rasterize([{ polygon, density: 1 }], size);
  const sample8 = sampledAperture(a, size, 8);
  const sample16 = sampledAperture(a, size, 16);
  const sample32 = sampledAperture(a, size, 32);
  const r128 = highSample(a, size, 128);
  const r256 = highSample(a, size, 256);
  const reference = summary(exact, size, a);
  const compareTextures = fixture.blades === 6 && fixture.radius === 14 && fixture.rotation === 0 && fixture.phase[0] === 0;
  const rendered = new Map<string, Float64Array>();
  if (compareTextures) {
    const uncentered = denseApertureKernel(a.radius, a.blades, a.rotation, 32);
    const shifted = new Float64Array(exact.length);
    const pad = (size - uncentered.size) >> 1;
    for (let y = 0; y < uncentered.size; y++) shifted.set(
      uncentered.weights.subarray(y * uncentered.size, (y + 1) * uncentered.size), (pad + y) * size + pad);
    referenceConvergence.push({ fixture, legacyHalfPixelL1: l1(exact, shifted) });
  }
  referenceConvergence.push({ fixture, r3L1: [sample8, sample16, sample32].map(values => l1(exact, values)),
    r128L1: l1(exact, r128), r256L1: l1(exact, r256), r128To256L1: l1(r128, r256) });

  for (const quality of ['preview', 'export'] as const) {
    const budget = quality === 'preview' ? 32 : 64;
    const count = budget / 4;
    const cells = voronoi(polygon, gaussianSites(a, count));
    const supports: Support[][] = [
      cells.map(polygon => ({ polygon, density: 1 })),
      cells.map(cell => {
        const support = rectangle(bounds(cell));
        return { polygon: support, density: area(cell) / area(support) };
      }),
      stripeSupports(polygon, count),
      stripeSupports(polygon, count, true),
    ];
    for (const [index, candidate] of candidates.entries()) {
      const pixels = rasterize(supports[index], size);
      const metrics = summary(pixels, size, a);
      const edges = compareEdges(metrics, reference);
      const diameterError = (metrics.diameter / reference.diameter - 1) * 100;
      // Include all directions. No pruning of invalid or degenerate reference widths.
      rows.push({ fixture, candidate: candidate.id, quality, representedCells: count,
        estimatedLookups: index === 0 ? null : 4 * count, diameterError, edges, metrics,
        reference: { ...reference }, kernelL1: l1(exact, pixels) });
      if (compareTextures && quality === 'export') rendered.set(candidate.id, pixels);
    }
  }

  // Limited independent spatially invariant transfer check on fixed texture inputs.
  if (compareTextures) {
    textureFixtureCount++;
    const contrastInputs = {
      grid: Float64Array.from({ length: 96 * 96 }, (_, i) => (((i % 96) >> 1) + (Math.floor(i / 96) >> 1)) % 2),
      ripples: Float64Array.from({ length: 96 * 96 }, (_, i) => 0.4 + 0.16 * Math.sin(i % 96 * 0.45 + Math.floor(i / 96) * 1.74)),
      forest: Float64Array.from({ length: 96 * 96 }, (_, i) => 0.42 + 0.13 * Math.sin(i % 96 * 2.3 + Math.floor(i / 96) * 0.91)
        + 0.09 * Math.sin((i + 1) * 19.23)),
    };
    const impulse = new Float64Array(size * size);
    impulse[middle * size + middle] = 1;
    for (const [sourceName, input] of Object.entries(contrastInputs)) {
      const apply = (kernel: Float64Array) => convolveFft(input, 96, 96, Float32Array.from(kernel), size);
      const dense = apply(sample32);
      const exactRef = apply(exact);
      const ref128 = apply(r128);
      const ref256 = apply(r256);
      const off = apply(impulse);
      const roiRMSE = (a: Float64Array, b: Float64Array) => {
        let sum = 0;
        for (let y = 18; y < 78; y++) for (let x = 18; x < 78; x++) sum += (a[y * 96 + x] - b[y * 96 + x]) ** 2;
        return Math.sqrt(sum / (60 * 60));
      };
      for (const [id, kernel] of rendered) {
        const on = apply(kernel);
        textureRows.push({ sourceName, candidate: id, roi: [18, 18, 60, 60],
          reconstructionDisabled: 'linear input with identity kernel, diagnostic comparator only',
          offVs256: roiRMSE(off, ref256), onVs256: roiRMSE(on, ref256), onVsDense: roiRMSE(on, dense),
          r1VsR3: roiRMSE(exactRef, dense), r2_128Vs256: roiRMSE(ref128, ref256), r2_256VsR3: roiRMSE(ref256, dense) });
      }
    }
    const images = [exact, sample32, r256, ...rendered.values()].map(values => heatmap(values, size, reference.peak));
    writeFileSync(resolve(output, 'psf-compare.png'), encodePng(sheet(images, images.length)));
    const measured = [['R1', exact], ['R3', sample32], ['R2_256', r256], ...rendered] as [string, Float64Array][];
    writeFileSync(resolve(output, 'directional-profile.json'), JSON.stringify({
      radialStep: DIAGNOSTIC.radialStep, aperture: a,
      profiles: Object.fromEntries(measured.map(([name, pixels]) => [name, directionalProfiles(pixels, size, a)])),
    }));
    const geometry = heatmap(exact, size, reference.peak);
    const contours = [exact, ...rendered.values()].map(values => {
      const display = heatmap(values, size, reference.peak);
      const iso = reference.peak / 2;
      for (let y = 1; y < size - 1; y++) for (let x = 1; x < size - 1; x++) {
        const at = y * size + x;
        if (values[at] >= iso && [at - 1, at + 1, at - size, at + size].some(k => values[k] < iso)) {
          display.data.set([58, 232, 228, 255], at * 4);
        }
      }
      return display;
    });
    writeFileSync(resolve(output, 'half-peak-contours.png'), encodePng(sheet([geometry, ...contours], contours.length + 1)));
    // Exact absolute difference and full per-ray 10–90% widths accompany this display.
    for (const [id, pixels] of rendered) {
      const difference = pixels.map((value, index) => Math.abs(value - exact[index]));
      writeFileSync(resolve(output, `${id}-difference.png`), encodePng(heatmap(difference, size, reference.peak)));
      galleryRows.push({ id, aperture: a, size, order: ['R1', 'R3', 'R2-256', ...rendered.keys()] });
      writeFileSync(resolve(output, `${id}-difference-f64.bin`), Buffer.from(difference.buffer));
    }
    for (const [id, values] of Object.entries({ R1: exact, R2_128: r128, R2_256: r256, R3: sample32 })) {
      writeFileSync(resolve(output, `${id}-psf-f64.bin`), Buffer.from(values.buffer));
    }
    writeFileSync(resolve(output, 'cell-supports.json'), JSON.stringify({
      aperture: a, voronoi: voronoi(polygon, gaussianSites(a, 16)), aperturePolygon: polygon,
      rim: stripeSupports(polygon, 16, true),
    }, null, 2));
  }
}
const comparisons = candidates.map(candidate => {
  const sampled = rows.filter(row => row.candidate === candidate.id);
  return { ...candidate, cases: sampled.length,
    g06Maximum: Math.max(...sampled.map(row => Math.abs(row.diameterError))),
    g07Maximum: Math.max(...sampled.map(row => row.edges.maximumIncrease ?? 0)),
    invalidCases: sampled.filter(row => row.edges.status === 'invalid').length,
    passes: sampled.filter(row => Math.abs(row.diameterError) <= 5 && row.edges.status === 'valid' &&
      row.edges.maximumIncrease! <= 10).length,
  };
});
writeFileSync(resolve(output, 'measurements.json'), JSON.stringify({
  diagnostic: DIAGNOSTIC, fixtures, rows, referenceConvergence, textureFixtureCount, textureRows, galleryRows, comparisons,
}, null, 2));
writeFileSync(resolve(output, 'candidate-comparison.csv'), [
  'candidate,quality,blades,rotation,radius,phaseX,phaseY,representedCells,estimatedLookups,diameterError,edgeIncrease,validDirections,energy,peak,interiorCV,void,outsideEnergy',
  ...rows.map(row => [row.candidate, row.quality, row.fixture.blades, row.fixture.rotation, row.fixture.radius, ...row.fixture.phase,
    row.representedCells, row.estimatedLookups, row.diameterError, row.edges.maximumIncrease, row.edges.validDirections,
    row.metrics.energy, row.metrics.peak, row.metrics.interiorCV, row.metrics.interiorVoid, row.metrics.outsideEnergy].join(',')),
].join('\n') + '\n');
console.log(JSON.stringify(comparisons, null, 2));
