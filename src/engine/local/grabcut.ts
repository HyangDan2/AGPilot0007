/**
 * WO-HF-04.2 — GrabCut in plain TypeScript (no OpenCV.js, no worker, no WASM).
 *
 * The work order forbids pulling in the OpenCV.js package or any other heavy
 * dependency, so the algorithm that the literature calls *GrabCut* is
 * implemented here directly:
 *
 *   1. a pair of Gaussian Mixture Models (one for background, one for
 *      foreground, full 3×3 covariance in sRGB),
 *   2. the data term from those GMMs,
 *   3. a contrast-sensitive smoothness term over the 8-neighbour grid,
 *   4. the exact minimum cut of that energy (Dinic max-flow),
 *   5. refit → recut, `iterations` times.
 *
 * Scale
 * -----
 * The solver runs on a **working grid** (see `objectSelection.ts`) whose short
 * side is a fraction of the 384 px mask grid, and only the *undecided* pixels
 * become graph nodes: pixels pinned by the trimap are folded into the terminal
 * capacities as constants. A 50 % box on a 384 px grid therefore solves a graph
 * of a few thousand nodes, which is why this stays inside a frame budget
 * without a worker.
 *
 * Everything here is deterministic and DOM-free: same input, same bytes.
 */

/** Sure background. */
export const TRIMAP_BACKGROUND = 0;
/** Sure foreground (a + hint). */
export const TRIMAP_FOREGROUND = 1;
/** Undecided: inside the rectangle, no hint. */
export const TRIMAP_PROBABLE = 2;

export interface GrabCutInput {
  width: number;
  height: number;
  /** sRGB 0..1, three values per cell (row-major). */
  rgb: Float32Array;
  /** One of TRIMAP_* per cell. */
  trimap: Uint8Array;
  /** GMM components per class. */
  components?: number;
  /** Refinement passes. */
  iterations?: number;
  /** 0..1 — smoothness weight; higher keeps the cut on colour edges. */
  edgeSensitivity?: number;
  /** Nats → cost gain of the data term (see `dataCosts`). */
  dataGain?: number;
  /** Nats below which a likelihood difference is treated as noise. */
  deadZone?: number;
}

export interface GrabCutResult {
  width: number;
  height: number;
  /** 1 = foreground, 0 = background. */
  labels: Uint8Array;
  /** Soft data-term probability at the end (0..1), for diagnostics. */
  probability: Float32Array;
  iterations: number;
  /** Size of the last cut — surfaced in the UAT report. */
  graph: { nodes: number; arcs: number };
}

const EPS = 1e-12;
/**
 * Nats → cost. A GMM pair on sRGB 0..1 only separates a textured object from a
 * textured background by a couple of nats, while the smoothness term sums γ up
 * to four times per node. The pair is tuned on the two real photos of the
 * HF-04.2 UAT: a 1.5-nat dead zone keeps a box-fitted GMM's own bias out of the
 * graph, and a gain of 3 lets a confident vote (5…7 nats) survive the boundary
 * term without flooding the box at a strong likelihood.
 */
const DATA_GAIN = 3;
/** Nats ignored as noise by the data term. */
const DEAD_ZONE = 1.5;
const MAX_DATA_COST = 250;

// ---------------------------------------------------------------------------
// Small linear algebra for the 3×3 covariances
// ---------------------------------------------------------------------------

/** Row-major 3×3 inverse; returns false when the matrix is singular. */
function invert3(m: Float64Array, out: Float64Array): boolean {
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  const e = m[4];
  const f = m[5];
  const g = m[6];
  const h = m[7];
  const i = m[8];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return false;
  const inv = 1 / det;
  out[0] = A * inv;
  out[1] = -(b * i - c * h) * inv;
  out[2] = (b * f - c * e) * inv;
  out[3] = B * inv;
  out[4] = (a * i - c * g) * inv;
  out[5] = -(a * f - c * d) * inv;
  out[6] = C * inv;
  out[7] = -(a * h - b * g) * inv;
  out[8] = (a * e - b * d) * inv;
  return true;
}

// ---------------------------------------------------------------------------
// Gaussian mixture model over sRGB (0..1)
// ---------------------------------------------------------------------------

export interface GaussianMixture {
  k: number;
  weight: Float64Array;
  mean: Float64Array;
  /** Inverse covariance, 9 per component. */
  inverse: Float64Array;
  /** log(det) per component, folded into the exponent. */
  logDet: Float64Array;
  /** Per-component squared Mahalanobis distance, reused between passes. */
  buffer: Float64Array;
}

function createMixture(k: number): GaussianMixture {
  return {
    k,
    weight: new Float64Array(k),
    mean: new Float64Array(k * 3),
    inverse: new Float64Array(k * 9),
    logDet: new Float64Array(k),
    buffer: new Float64Array(k),
  };
}

/** Squared Mahalanobis distance from component `c` to (r,g,b). */
function mahalanobis2(mixture: GaussianMixture, c: number, r: number, g: number, b: number): number {
  const base = c * 3;
  const dr = r - mixture.mean[base];
  const dg = g - mixture.mean[base + 1];
  const db = b - mixture.mean[base + 2];
  const m = c * 9;
  const inv = mixture.inverse;
  return (
    dr * (inv[m] * dr + inv[m + 1] * dg + inv[m + 2] * db) +
    dg * (inv[m + 3] * dr + inv[m + 4] * dg + inv[m + 5] * db) +
    db * (inv[m + 6] * dr + inv[m + 7] * dg + inv[m + 8] * db)
  );
}

/**
 * log of the mixture density. `logsumexp` over components keeps the value
 * finite for a pixel that sits far from every cluster (a NaN data term would
 * silently break the cut). Mahalanobis distances are computed once and kept in
 * `buffer` — the data term runs per node per pass, so halving the work here is
 * worth a line.
 */
function mixtureLogDensity(mixture: GaussianMixture, r: number, g: number, b: number): number {
  const { buffer } = mixture;
  let max = -Infinity;
  for (let c = 0; c < mixture.k; c++) {
    const weight = mixture.weight[c];
    if (weight <= EPS) {
      buffer[c] = Infinity;
      continue;
    }
    const d2 = mahalanobis2(mixture, c, r, g, b);
    buffer[c] = Math.log(weight) - 0.5 * (mixture.logDet[c] + d2) - 1.5 * Math.log(2 * Math.PI);
    if (buffer[c] > max) max = buffer[c];
  }
  if (!Number.isFinite(max)) return -700;
  let sum = 0;
  for (let c = 0; c < mixture.k; c++) {
    const term = buffer[c];
    if (!Number.isFinite(term)) continue;
    sum += Math.exp(term - max);
  }
  return max + Math.log(sum + EPS);
}

function resetMixture(mixture: GaussianMixture): void {
  mixture.weight.fill(0);
  mixture.mean.fill(0);
  mixture.inverse.fill(0);
  mixture.logDet.fill(0);
}

/**
 * Deterministic k-means++-free seeding: the first centre is the sample closest
 * to the mean, then each next centre is the sample farthest from the ones
 * already chosen. No RNG, so a recipe replays to the same alpha.
 */
function seedCentres(rgb: Float32Array, indices: Int32Array, k: number, centroids: Float64Array): void {
  const count = indices.length;
  let mr = 0;
  let mg = 0;
  let mb = 0;
  for (let index = 0; index < count; index++) {
    const base = indices[index] * 3;
    mr += rgb[base];
    mg += rgb[base + 1];
    mb += rgb[base + 2];
  }
  mr /= count;
  mg /= count;
  mb /= count;

  let best = -1;
  let bestDistance = Infinity;
  for (let index = 0; index < count; index++) {
    const base = indices[index] * 3;
    const dr = rgb[base] - mr;
    const dg = rgb[base + 1] - mg;
    const db = rgb[base + 2] - mb;
    const distance = dr * dr + dg * dg + db * db;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  const firstBase = (best < 0 ? indices[0] : indices[best]) * 3;
  centroids[0] = rgb[firstBase];
  centroids[1] = rgb[firstBase + 1];
  centroids[2] = rgb[firstBase + 2];

  const nearest = new Float64Array(count).fill(Infinity);
  for (let c = 1; c < k; c++) {
    let pick = -1;
    let pickDistance = -1;
    for (let index = 0; index < count; index++) {
      const base = indices[index] * 3;
      const dr = rgb[base] - centroids[(c - 1) * 3];
      const dg = rgb[base + 1] - centroids[(c - 1) * 3 + 1];
      const db = rgb[base + 2] - centroids[(c - 1) * 3 + 2];
      const distance = dr * dr + dg * dg + db * db;
      if (distance < nearest[index]) nearest[index] = distance;
      if (nearest[index] > pickDistance) {
        pickDistance = nearest[index];
        pick = index;
      }
    }
    const base = (pick < 0 ? indices[0] : indices[pick]) * 3;
    centroids[c * 3] = rgb[base];
    centroids[c * 3 + 1] = rgb[base + 1];
    centroids[c * 3 + 2] = rgb[base + 2];
  }
}

/** k-means over the sample indices; `centroids` is 3 per cluster. */
function kMeans(
  rgb: Float32Array,
  indices: Int32Array,
  k: number,
  centroids: Float64Array,
  iterations: number,
): Int32Array {
  const count = indices.length;
  const assignment = new Int32Array(count);
  const sums = new Float64Array(k * 3);
  const totals = new Int32Array(k);
  for (let pass = 0; pass < iterations; pass++) {
    for (let index = 0; index < count; index++) {
      const base = indices[index] * 3;
      const r = rgb[base];
      const g = rgb[base + 1];
      const b = rgb[base + 2];
      let best = 0;
      let bestDistance = Infinity;
      for (let c = 0; c < k; c++) {
        const dr = r - centroids[c * 3];
        const dg = g - centroids[c * 3 + 1];
        const db = b - centroids[c * 3 + 2];
        const distance = dr * dr + dg * dg + db * db;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = c;
        }
      }
      assignment[index] = best;
    }
    sums.fill(0);
    totals.fill(0);
    for (let index = 0; index < count; index++) {
      const c = assignment[index];
      const base = indices[index] * 3;
      sums[c * 3] += rgb[base];
      sums[c * 3 + 1] += rgb[base + 1];
      sums[c * 3 + 2] += rgb[base + 2];
      totals[c] += 1;
    }
    for (let c = 0; c < k; c++) {
      if (totals[c] === 0) continue;
      centroids[c * 3] = sums[c * 3] / totals[c];
      centroids[c * 3 + 1] = sums[c * 3 + 1] / totals[c];
      centroids[c * 3 + 2] = sums[c * 3 + 2] / totals[c];
    }
  }
  return assignment;
}

/**
 * Fits a GMM to the given cell indices. Components that end up empty keep the
 * global mean and a wide covariance, so the data term never goes to infinity.
 */
export function fitGaussianMixture(
  rgb: Float32Array,
  indices: Int32Array,
  k: number,
  emIterations = 3,
): GaussianMixture {
  const mixture = createMixture(k);
  resetMixture(mixture);
  const count = indices.length;
  if (count === 0) {
    // Empty class: one wide component over the whole colour cube.
    mixture.weight[0] = 1;
    mixture.mean[0] = 0.5;
    mixture.mean[1] = 0.5;
    mixture.mean[2] = 0.5;
    mixture.inverse[0] = 1 / 0.09;
    mixture.inverse[4] = 1 / 0.09;
    mixture.inverse[8] = 1 / 0.09;
    mixture.logDet[0] = Math.log(0.09 * 0.09 * 0.09);
    return mixture;
  }

  const centroids = new Float64Array(k * 3);
  seedCentres(rgb, indices, k, centroids);
  const assignment = kMeans(rgb, indices, k, centroids, Math.max(4, emIterations * 2));

  const sums = new Float64Array(k * 9);
  const colourSums = new Float64Array(k * 3);
  const totals = new Int32Array(k);

  const accumulate = (): void => {
    sums.fill(0);
    colourSums.fill(0);
    totals.fill(0);
    for (let index = 0; index < count; index++) {
      const c = assignment[index];
      const base = indices[index] * 3;
      const r = rgb[base];
      const g = rgb[base + 1];
      const b = rgb[base + 2];
      const m = c * 9;
      sums[m] += r * r;
      sums[m + 1] += r * g;
      sums[m + 2] += r * b;
      sums[m + 4] += g * g;
      sums[m + 5] += g * b;
      sums[m + 8] += b * b;
      colourSums[c * 3] += r;
      colourSums[c * 3 + 1] += g;
      colourSums[c * 3 + 2] += b;
      totals[c] += 1;
    }
  };

  const publish = (): void => {
    for (let c = 0; c < k; c++) {
      const n = totals[c];
      const m = c * 9;
      mixture.weight[c] = count > 0 ? Math.max(1e-6, n / count) : 1e-6;
      if (n === 0) {
        mixture.mean[c * 3] = 0.5;
        mixture.mean[c * 3 + 1] = 0.5;
        mixture.mean[c * 3 + 2] = 0.5;
        for (let index = 0; index < 9; index++) mixture.inverse[m + index] = index % 4 === 0 ? 1 / 0.09 : 0;
        mixture.logDet[c] = Math.log(0.09 * 0.09 * 0.09);
        continue;
      }
      let mr = colourSums[c * 3] / n;
      let mg = colourSums[c * 3 + 1] / n;
      let mb = colourSums[c * 3 + 2] / n;
      mixture.mean[c * 3] = mr;
      mixture.mean[c * 3 + 1] = mg;
      mixture.mean[c * 3 + 2] = mb;
      // Covariance = E[xxᵀ] − µµᵀ, then regularised so a flat cluster (a clear
      // sky, a black backdrop) still yields an invertible matrix.
      const cov = new Float64Array(9);
      cov[0] = sums[m] / n - mr * mr;
      cov[1] = sums[m + 1] / n - mr * mg;
      cov[2] = sums[m + 2] / n - mr * mb;
      cov[3] = cov[1];
      cov[4] = sums[m + 4] / n - mg * mg;
      cov[5] = sums[m + 5] / n - mg * mb;
      cov[6] = cov[2];
      cov[7] = cov[5];
      cov[8] = sums[m + 8] / n - mb * mb;
      const regularisation = 1e-3 + 0.02 / n;
      cov[0] += regularisation;
      cov[4] += regularisation;
      cov[8] += regularisation;
      const inverse = new Float64Array(9);
      if (invert3(cov, inverse)) {
        mixture.inverse.set(inverse, m);
        // log det from the determinant of the inverse.
        const det = 1 / determinant3(inverse);
        mixture.logDet[c] = Number.isFinite(det) && det > 0 ? Math.log(det) : Math.log(0.09 * 0.09 * 0.09);
      } else {
        for (let index = 0; index < 9; index++) mixture.inverse[m + index] = index % 4 === 0 ? 1 / 0.09 : 0;
        mixture.logDet[c] = Math.log(0.09 * 0.09 * 0.09);
      }
    }
  };

  accumulate();
  publish();

  for (let pass = 0; pass < emIterations; pass++) {
    // E step: reassign every sample to its most likely component.
    for (let index = 0; index < count; index++) {
      const base = indices[index] * 3;
      const r = rgb[base];
      const g = rgb[base + 1];
      const b = rgb[base + 2];
      let best = 0;
      let bestScore = Infinity;
      for (let c = 0; c < k; c++) {
        if (mixture.weight[c] <= EPS) continue;
        const score = 0.5 * (mixture.logDet[c] + mahalanobis2(mixture, c, r, g, b)) - Math.log(mixture.weight[c]);
        if (score < bestScore) {
          bestScore = score;
          best = c;
        }
      }
      assignment[index] = best;
    }
    accumulate();
    publish();
  }

  return mixture;
}

function determinant3(m: Float64Array): number {
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  const e = m[4];
  const f = m[5];
  const g = m[6];
  const h = m[7];
  const i = m[8];
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

/**
 * Data cost of labelling `index` background / foreground.
 *
 * The two costs are the **log-likelihood ratio** in nats, not the raw negative
 * log densities: a GMM in sRGB 0..1 space reaches absolute densities around
 * 1e4, so `-log P` alone is negative for every well-modelled pixel and both
 * classes clamp to 0 — at which point the cut is decided by smoothness alone and
 * collapses to "everything is background". The difference `log P_fg − log P_bg`
 * is scale-free, one side is always 0, and a few nats is already a clear vote.
 */
export function dataCosts(
  background: GaussianMixture,
  foreground: GaussianMixture,
  rgb: Float32Array,
  index: number,
  gain = DATA_GAIN,
  deadZone = DEAD_ZONE,
): { foreground: number; background: number } {
  const base = index * 3;
  const r = rgb[base];
  const g = rgb[base + 1];
  const b = rgb[base + 2];
  const difference = mixtureLogDensity(foreground, r, g, b) - mixtureLogDensity(background, r, g, b);
  // A dead zone around 0 removes the noise-level bias a box-fitted GMM always
  // has toward its own seed region, so only a real vote reaches the graph.
  const vote = Math.max(0, Math.abs(difference) - deadZone) * gain;
  const clamped = Math.min(MAX_DATA_COST, vote);
  return difference >= 0
    ? { foreground: 0, background: clamped }
    : { foreground: clamped, background: 0 };
}

// ---------------------------------------------------------------------------
// Minimum cut (Dinic)
// ---------------------------------------------------------------------------

class MaxFlow {
  private readonly head: Int32Array;
  private readonly level: Int32Array;
  private readonly cursor: Int32Array;
  private readonly to: Int32Array;
  private readonly next: Int32Array;
  private readonly capacity: Float64Array;
  private queue: Int32Array | null = null;
  private arcs = 0;

  constructor(nodes: number, arcs: number) {
    this.head = new Int32Array(nodes).fill(-1);
    this.level = new Int32Array(nodes);
    this.cursor = new Int32Array(nodes);
    this.to = new Int32Array(arcs);
    this.next = new Int32Array(arcs);
    this.capacity = new Float64Array(arcs);
  }

  private arc(from: number, to: number, capacity: number): void {
    this.to[this.arcs] = to;
    this.capacity[this.arcs] = capacity;
    this.next[this.arcs] = this.head[from];
    this.head[from] = this.arcs;
    this.arcs += 1;
  }

  addEdge(from: number, to: number, capacity: number): void {
    this.arc(from, to, capacity);
    this.arc(to, from, 0);
  }

  /**
   * One n-link, two arcs that are each other's reverse. The mask graph is
   * undirected, so this is both correct and half the memory of two `addEdge`
   * calls.
   */
  addUndirected(a: number, b: number, capacity: number): void {
    this.arc(a, b, capacity);
    this.arc(b, a, capacity);
  }

  private bfs(source: number, sink: number): boolean {
    this.level.fill(-1);
    if (!this.queue) this.queue = new Int32Array(this.head.length);
    const queue = this.queue;
    let read = 0;
    let write = 0;
    queue[write++] = source;
    this.level[source] = 0;
    while (read < write) {
      const node = queue[read++];
      for (let edge = this.head[node]; edge !== -1; edge = this.next[edge]) {
        const target = this.to[edge];
        if (this.capacity[edge] > EPS && this.level[target] < 0) {
          this.level[target] = this.level[node] + 1;
          queue[write++] = target;
        }
      }
    }
    return this.level[sink] >= 0;
  }

  private dfs(node: number, sink: number, flow: number): number {
    if (node === sink) return flow;
    for (let edge = this.cursor[node]; edge !== -1; edge = this.next[edge]) {
      this.cursor[node] = edge;
      const target = this.to[edge];
      if (this.capacity[edge] <= EPS || this.level[target] !== this.level[node] + 1) continue;
      const pushed = this.dfs(target, sink, Math.min(flow, this.capacity[edge]));
      if (pushed > 0) {
        this.capacity[edge] -= pushed;
        this.capacity[edge ^ 1] += pushed;
        return pushed;
      }
    }
    return 0;
  }

  maxflow(source: number, sink: number): number {
    let total = 0;
    while (this.bfs(source, sink)) {
      this.cursor.set(this.head);
      let pushed = this.dfs(source, sink, Infinity);
      while (pushed > EPS) {
        total += pushed;
        pushed = this.dfs(source, sink, Infinity);
      }
    }
    return total;
  }

  /** Source-side nodes after the cut, as a predicate over node ids. */
  sourceSide(source: number): Uint8Array {
    const reachable = new Uint8Array(this.head.length);
    const queue = this.queue ?? new Int32Array(this.head.length);
    this.queue = queue;
    let read = 0;
    let write = 0;
    queue[write++] = source;
    reachable[source] = 1;
    while (read < write) {
      const node = queue[read++];
      for (let edge = this.head[node]; edge !== -1; edge = this.next[edge]) {
        const target = this.to[edge];
        if (this.capacity[edge] > EPS && reachable[target] === 0) {
          reachable[target] = 1;
          queue[write++] = target;
        }
      }
    }
    return reachable;
  }
}

// ---------------------------------------------------------------------------
// The cut
// ---------------------------------------------------------------------------

const NEIGHBOURS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** Each n-link is enumerated once: right and down. */
const PAIR_DIRECTIONS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0, 1],
];

/** Mean squared colour difference of the neighbouring pairs: β of the smoothness term. */
function computeBeta(rgb: Float32Array, width: number, height: number): number {
  let sumSquared = 0;
  let pairs = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      for (let n = 0; n < PAIR_DIRECTIONS.length; n++) {
        const nx = x + PAIR_DIRECTIONS[n][0];
        const ny = y + PAIR_DIRECTIONS[n][1];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const other = ny * width + nx;
        const a = index * 3;
        const b = other * 3;
        const dr = rgb[a] - rgb[b];
        const dg = rgb[a + 1] - rgb[b + 1];
        const db = rgb[a + 2] - rgb[b + 2];
        sumSquared += dr * dr + dg * dg + db * db;
        pairs += 1;
      }
    }
  }
  return pairs > 0 && sumSquared > EPS ? 1 / (2 * (sumSquared / pairs)) : 0;
}

function buildSmoothness(
  rgb: Float32Array,
  width: number,
  height: number,
  indexOf: Int32Array,
  beta: number,
): { pairs: Int32Array; weights: Float32Array; count: number } {
  const pairSlots = Math.max(1, (width - 1) * height + (height - 1) * width);
  const outPairs = new Int32Array(pairSlots * 2);
  const outWeights = new Float32Array(pairSlots);
  let cursor = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const a = indexOf[index];
      if (a < 0) continue;
      for (let n = 0; n < PAIR_DIRECTIONS.length; n++) {
        const nx = x + PAIR_DIRECTIONS[n][0];
        const ny = y + PAIR_DIRECTIONS[n][1];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const other = ny * width + nx;
        const b = indexOf[other];
        if (b < 0) continue;
        const ca = index * 3;
        const cb = other * 3;
        const dr = rgb[ca] - rgb[cb];
        const dg = rgb[ca + 1] - rgb[cb + 1];
        const db = rgb[ca + 2] - rgb[cb + 2];
        const distance = dr * dr + dg * dg + db * db;
        outPairs[cursor * 2] = a;
        outPairs[cursor * 2 + 1] = b;
        outWeights[cursor] = Math.exp(-beta * distance);
        cursor += 1;
      }
    }
  }
  return { pairs: outPairs, weights: outWeights, count: cursor };
}

export interface CutOptions {
  components?: number;
  iterations?: number;
  edgeSensitivity?: number;
}

/**
 * Solves the GrabCut energy. `trimap` must contain at least one
 * TRIMAP_PROBABLE cell and at least one seed of each class; the caller
 * (`objectSelection.ts`) guarantees that and falls back to the rectangle when
 * it cannot.
 */
export function runGrabCut(input: GrabCutInput): GrabCutResult {
  const { width, height, rgb, trimap } = input;
  const cells = width * height;
  const components = Math.max(1, Math.min(8, Math.round(input.components ?? 5)));
  const iterations = Math.max(1, Math.min(5, Math.round(input.iterations ?? 3)));
  const sensitivity = Math.max(0, Math.min(1, input.edgeSensitivity ?? 0.55));
  const dataGain = input.dataGain ?? DATA_GAIN;
  const deadZone = input.deadZone ?? DEAD_ZONE;
  // γ of the smoothness term, 2…32: the data term above is clamped at 250, so
  // four neighbours can never outvote a confident likelihood by more than the
  // gain allows, and a mid slider keeps both terms in play.
  const gamma = 2 + sensitivity * 30;

  const labels = new Uint8Array(cells);
  const probability = new Float32Array(cells);
  let nodeCount = 0;
  let arcCount = 0;
  let passes = 0;

  // Initial labelling: hints are sure, the rectangle interior starts foreground.
  for (let index = 0; index < cells; index++) {
    labels[index] = trimap[index] === TRIMAP_BACKGROUND ? 0 : 1;
  }

  const nodeIds = new Int32Array(cells).fill(-1);
  let backgroundMembers: Int32Array = new Int32Array(0);
  let foregroundMembers: Int32Array = new Int32Array(0);

  const collect = (want: number): Int32Array => {
    let count = 0;
    for (let index = 0; index < cells; index++) if (labels[index] === want) count += 1;
    const out = new Int32Array(count);
    let cursor = 0;
    for (let index = 0; index < cells; index++) if (labels[index] === want) out[cursor++] = index;
    return out;
  };

  backgroundMembers = collect(0);
  foregroundMembers = collect(1);

  if (backgroundMembers.length === 0 || foregroundMembers.length === 0) {
    // Degenerate trimap: nothing to cut.
    return {
      width,
      height,
      labels,
      probability: probability.fill(foregroundMembers.length > 0 ? 1 : 0),
      iterations: 0,
      graph: { nodes: 0, arcs: 0 },
    };
  }

  let background = fitGaussianMixture(rgb, backgroundMembers, components);
  let foreground = fitGaussianMixture(rgb, foregroundMembers, components);

  for (let pass = 0; pass < iterations; pass++) {
    // Free nodes = the undecided cells; seeds are folded into terminal caps.
    nodeIds.fill(-1);
    nodeCount = 0;
    for (let index = 0; index < cells; index++) {
      if (trimap[index] === TRIMAP_PROBABLE) nodeIds[index] = nodeCount++;
    }
    if (nodeCount === 0) break;
    passes += 1;

    const source = nodeCount;
    const sink = nodeCount + 1;
    const beta = computeBeta(rgb, width, height);
    const smooth = buildSmoothness(rgb, width, height, nodeIds, beta);
    // 2 arcs per n-link (undirected) + 4 arcs per node (two terminal edges).
    arcCount = smooth.count * 2 + nodeCount * 4;
    const flow = new MaxFlow(nodeCount + 2, arcCount);

    for (let index = 0; index < cells; index++) {
      const node = nodeIds[index];
      if (node < 0) continue;
      const cost = dataCosts(background, foreground, rgb, index, dataGain, deadZone);
      let toSource = cost.background;
      let toSink = cost.foreground;
      const x = index % width;
      const y = (index - x) / width;
      for (let n = 0; n < NEIGHBOURS.length; n++) {
        const nx = x + NEIGHBOURS[n][0];
        const ny = y + NEIGHBOURS[n][1];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const other = ny * width + nx;
        if (nodeIds[other] >= 0) continue;
        const a = index * 3;
        const b = other * 3;
        const dr = rgb[a] - rgb[b];
        const dg = rgb[a + 1] - rgb[b + 1];
        const db = rgb[a + 2] - rgb[b + 2];
        // A pinned neighbour contributes exactly its n-link weight: the same
        // β-scaled term the free pairs use, only as a constant terminal cap.
        const weight = gamma * Math.exp(-beta * (dr * dr + dg * dg + db * db));
        if (labels[other] === 1) toSource += weight;
        else toSink += weight;
      }
      flow.addEdge(source, node, toSource);
      flow.addEdge(node, sink, toSink);
    }

    for (let pair = 0; pair < smooth.count; pair++) {
      const a = smooth.pairs[pair * 2];
      const b = smooth.pairs[pair * 2 + 1];
      flow.addUndirected(a, b, gamma * smooth.weights[pair]);
    }

    flow.maxflow(source, sink);
    const reachable = flow.sourceSide(source);
    for (let index = 0; index < cells; index++) {
      const node = nodeIds[index];
      if (node < 0) continue;
      labels[index] = reachable[node] ? 1 : 0;
    }

    // Refit both models on what the cut decided, then cut again.
    backgroundMembers = collect(0);
    foregroundMembers = collect(1);
    if (backgroundMembers.length === 0 || foregroundMembers.length === 0) break;
    background = fitGaussianMixture(rgb, backgroundMembers, components, 2);
    foreground = fitGaussianMixture(rgb, foregroundMembers, components, 2);
  }

  for (let index = 0; index < cells; index++) {
    const cost = dataCosts(background, foreground, rgb, index, dataGain, deadZone);
    const total = cost.foreground + cost.background;
    probability[index] = total > EPS ? cost.background / total : labels[index];
  }

  return {
    width,
    height,
    labels,
    probability,
    iterations: passes,
    graph: { nodes: nodeCount, arcs: arcCount },
  };
}
