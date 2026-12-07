/**
 * WO-HF-04.2.1 · FIX-01 — hole filling and micro-disconnection repair for a
 * cut mask.
 *
 * This is a **post-processor**, not a new segmenter: it runs on the binary
 * result of the existing GrabCut solve (`objectSelection.ts`) and touches
 * nothing else. No model, no second inference, no change to the colour or
 * brush sources.
 *
 * What it fixes
 * -------------
 * A rectangle-driven cut treats "this pixel is foreground" as a per-pixel
 * decision. On a face that leaves the eyes and the mouth out of the mask (they
 * are dark, so the data term prefers background), and on a textured boundary it
 * leaves one- or two-cell breaks. Both look like a defect: the adjustment
 * shows up around the eyelids instead of on the face.
 *
 * What it must not break
 * ----------------------
 * An enclosed area is not automatically a defect. The gap between an arm and
 * the body, or between a chair's back and its seat, is real background that a
 * hole-filler will happily swallow. So a hole is only filled when **all** of
 * these hold:
 *
 *  1. It is enclosed — not connected to the frame border through background
 *     cells (4-connectivity). Anything reachable from the border is outside the
 *     object by definition and is never touched.
 *  2. It is small — both absolutely (`maxHoleCells`) and relative to the
 *     object's own area (`maxHoleRatio`). A real gap between limbs is one or two
 *     orders of magnitude larger than an eye socket.
 *  3. No protected cell lies inside it. Protection is the user's own statement
 *     about that area: a Background hint (−), or a Remove-brush stroke on the
 *     same layer. Those are preserved even when the hole would otherwise qualify.
 *
 * Morphological closing is the same story at a smaller scale: it is applied with
 * a 1-cell radius (3×3), which can only bridge a break of one or two cells, and
 * it never writes over a protected cell. Small isolated islands (dust the cut
 * picked up) are dropped, again never a protected one.
 *
 * Soft edges
 * ----------
 * The cut is upsampled to the mask grid and refined with a guided filter before
 * this runs, so the input is a coverage map in 0..1 and not a strict bitmap.
 * Binarisation uses `threshold`; the cells this module fills get the local ring
 * value (or 1 when the ring is already solid) so the filled area does not
 * introduce a hard step against a soft boundary.
 */

export interface HoleFillOptions {
  /** Coverage above which a cell counts as foreground. */
  threshold?: number;
  /** Enclosed background areas larger than this many cells are real background. */
  maxHoleCells?: number;
  /** Enclosed background areas larger than this share of the object are real background. */
  maxHoleRatio?: number;
  /** Isolated foreground islands smaller than this many cells are dropped. */
  minIslandCells?: number;
  /** Radius of the closing kernel, in cells (1 = a 3×3 kernel). */
  closeRadius?: number;
}

export interface HoleStats {
  /** Enclosed background components found (before the size test). */
  holes: number;
  /** Enclosed components that were filled. */
  holesFilled: number;
  /** Cells written by the hole fill. */
  filledCells: number;
  /** Cells bridged by the closing pass. */
  closedCells: number;
  /** Isolated foreground components dropped. */
  islandsRemoved: number;
  /** Cells kept because the user protected them. */
  protectedCells: number;
  /** Object area (foreground cells) before the pass. */
  objectCells: number;
}

export interface HoleFillInput {
  /** Coverage 0..1, row-major, length `width * height`. */
  mask: Float32Array;
  width: number;
  height: number;
  /**
   * Optional 1-per-cell protection (background hints, Remove-brush coverage).
   * A protected cell is never written by any pass of this module.
   */
  protect?: Uint8Array | null;
}

export interface HoleFillResult {
  data: Float32Array;
  stats: HoleStats;
}

const DEFAULT_THRESHOLD = 0.5;
/**
 * 3 % of the working area for a box-anchored solve is far above an eye socket
 * (a few dozen cells at 192 px) and far below a gap between an arm and a torso
 * (a few thousand). Both bounds are applied so a tiny object cannot have a small
 * absolute limit and a huge one cannot have a huge limit.
 */
const DEFAULT_MAX_HOLE_RATIO = 0.03;
const DEFAULT_MAX_HOLE_CELLS = 900;
const DEFAULT_MIN_ISLAND_CELLS = 24;

function zeroStats(): HoleStats {
  return {
    holes: 0,
    holesFilled: 0,
    filledCells: 0,
    closedCells: 0,
    islandsRemoved: 0,
    protectedCells: 0,
    objectCells: 0,
  };
}

/** Flood fill over 4-neighbours, writing `label` into `visited`. */
function flood(
  start: number,
  width: number,
  height: number,
  passable: (index: number) => boolean,
  visited: Uint8Array,
  label: number,
  cells: number[],
): number {
  const stack: number[] = [start];
  visited[start] = 1;
  let count = 0;
  while (stack.length > 0) {
    const index = stack.pop() as number;
    cells.push(index);
    count += 1;
    const x = index % width;
    const y = (index - x) / width;
    if (x > 0) {
      const next = index - 1;
      if (!visited[next] && passable(next)) {
        visited[next] = label;
        stack.push(next);
      }
    }
    if (x + 1 < width) {
      const next = index + 1;
      if (!visited[next] && passable(next)) {
        visited[next] = label;
        stack.push(next);
      }
    }
    if (y > 0) {
      const next = index - width;
      if (!visited[next] && passable(next)) {
        visited[next] = label;
        stack.push(next);
      }
    }
    if (y + 1 < height) {
      const next = index + width;
      if (!visited[next] && passable(next)) {
        visited[next] = label;
        stack.push(next);
      }
    }
  }
  return count;
}

/**
 * Removes small, isolated foreground islands. The largest component is always
 * kept; a component is dropped only when it is both tiny in absolute terms and
 * small next to the object, so a genuinely separate second object (a hand
 * peeking out of the box) survives.
 */
function removeIslands(
  binary: Uint8Array,
  width: number,
  height: number,
  protect: Uint8Array | null,
  minIslandCells: number,
  stats: HoleStats,
): void {
  const visited = new Uint8Array(binary.length);
  const components: { cells: number[]; protectedCell: boolean }[] = [];
  for (let index = 0; index < binary.length; index++) {
    if (!binary[index] || visited[index]) continue;
    const cells: number[] = [];
    flood(index, width, height, (next) => binary[next] === 1, visited, 1, cells);
    let protectedCell = false;
    if (protect) {
      for (const cell of cells) {
        if (protect[cell]) {
          protectedCell = true;
          break;
        }
      }
    }
    components.push({ cells, protectedCell });
  }
  if (components.length <= 1) return;
  let largest = 0;
  for (const component of components) if (component.cells.length > largest) largest = component.cells.length;
  for (const component of components) {
    if (component.cells.length === largest) continue;
    const tiny = component.cells.length < minIslandCells;
    const smallNextToObject = component.cells.length < largest * 0.02;
    if (!tiny || !smallNextToObject || component.protectedCell) continue;
    for (const cell of component.cells) binary[cell] = 0;
    stats.islandsRemoved += 1;
  }
}

/**
 * Marks every background cell reachable from the frame border. Everything not
 * marked is enclosed by the object.
 */
function markExterior(
  binary: Uint8Array,
  width: number,
  height: number,
  exterior: Uint8Array,
): void {
  const queue: number[] = [];
  const seed = (index: number): void => {
    if (binary[index] || exterior[index]) return;
    exterior[index] = 1;
    queue.push(index);
  };
  for (let x = 0; x < width; x++) {
    seed(x);
    seed((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    seed(y * width);
    seed(y * width + width - 1);
  }
  let head = 0;
  while (head < queue.length) {
    const index = queue[head++];
    const x = index % width;
    const y = (index - x) / width;
    if (x > 0) seed(index - 1);
    if (x + 1 < width) seed(index + 1);
    if (y > 0) seed(index - width);
    if (y + 1 < height) seed(index + width);
  }
}

/**
 * Fill value for a hole: the strongest coverage on its ring. A hole is by
 * definition surrounded by object, so the correct value is the object's own —
 * a median would leave the eye at ~0.85 and paint a faint halo into the
 * adjustment. The guard keeps a hole that only touches a soft boundary from
 * being filled with less than solid coverage.
 */
function ringFillValue(
  mask: Float32Array,
  cells: number[],
  width: number,
  height: number,
  threshold: number,
): number {
  let best = 0;
  const seen = new Set<number>();
  for (const index of cells) {
    const x = index % width;
    const y = (index - x) / width;
    const neighbours = [
      x > 0 ? index - 1 : -1,
      x + 1 < width ? index + 1 : -1,
      y > 0 ? index - width : -1,
      y + 1 < height ? index + width : -1,
    ];
    for (const next of neighbours) {
      if (next < 0 || seen.has(next)) continue;
      seen.add(next);
      if (mask[next] > best) best = mask[next];
    }
  }
  // An eye on a face whose ring is solid coverage fills at 1.0; a hole that only
  // touches a soft boundary keeps that level rather than inventing a hard edge.
  return Math.max(best, threshold);
}

/**
 * 3×3 closing (dilate then erode). Only the cells the closing adds are written,
 * and only when they are not protected — a closing pass is there to join a
 * one-cell break, not to grow the object.
 */
function closeBinary(
  binary: Uint8Array,
  width: number,
  height: number,
  protect: Uint8Array | null,
  radius: number,
  stats: HoleStats,
): void {
  if (radius <= 0) return;
  const r = Math.min(2, Math.round(radius));
  const dilated = new Uint8Array(binary.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!binary[y * width + x]) continue;
      for (let dy = -r; dy <= r; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -r; dx <= r; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          dilated[ny * width + nx] = 1;
        }
      }
    }
  }
  const eroded = new Uint8Array(binary.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let inside = 1;
      for (let dy = -r; dy <= r && inside; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) {
          inside = 0;
          break;
        }
        for (let dx = -r; dx <= r; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) {
            inside = 0;
            break;
          }
          if (!dilated[ny * width + nx]) {
            inside = 0;
            break;
          }
        }
      }
      eroded[y * width + x] = inside;
    }
  }
  // Cells the closing added: closed minus original, and never at the frame edge
  // (erosion cannot produce them there anyway).
  for (let index = 0; index < binary.length; index++) {
    if (!eroded[index] || binary[index]) continue;
    if (protect && protect[index]) continue;
    binary[index] = 1;
    stats.closedCells += 1;
  }
}

/**
 * Runs the repair pass. Deterministic: the same input always produces the same
 * output (fixed scan order, no hashing, no randomness).
 */
export function fillMaskHoles(input: HoleFillInput, options: HoleFillOptions = {}): HoleFillResult {
  const { mask, width, height } = input;
  const protect = input.protect ?? null;
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const maxHoleCells = options.maxHoleCells ?? DEFAULT_MAX_HOLE_CELLS;
  const maxHoleRatio = options.maxHoleRatio ?? DEFAULT_MAX_HOLE_RATIO;
  const minIslandCells = options.minIslandCells ?? DEFAULT_MIN_ISLAND_CELLS;
  const closeRadius = options.closeRadius ?? 1;
  const stats = zeroStats();
  const data = new Float32Array(mask);

  const cells = width * height;
  if (cells === 0) return { data, stats };

  const binary = new Uint8Array(cells);
  for (let index = 0; index < cells; index++) {
    if (data[index] >= threshold) {
      binary[index] = 1;
      stats.objectCells += 1;
    }
  }
  if (protect) {
    for (let index = 0; index < cells; index++) if (protect[index]) stats.protectedCells += 1;
  }
  if (stats.objectCells === 0) return { data, stats };

  // 1. Dust: a cut inside a rectangle occasionally keeps a few isolated cells.
  //    Removing them first keeps them from looking like a ring around a hole.
  removeIslands(binary, width, height, protect, minIslandCells, stats);

  // 2. Enclosed background components.
  const exterior = new Uint8Array(cells);
  markExterior(binary, width, height, exterior);
  const visited = new Uint8Array(cells);
  for (let index = 0; index < cells; index++) {
    if (binary[index] || exterior[index] || visited[index]) continue;
    const holeCells: number[] = [];
    flood(index, width, height, (next) => binary[next] === 0 && !exterior[next], visited, 1, holeCells);
    stats.holes += 1;
    const ratioLimit = Math.max(8, Math.floor(stats.objectCells * maxHoleRatio));
    const limit = Math.min(maxHoleCells, ratioLimit);
    if (holeCells.length > limit) continue;
    let protectedHole = false;
    if (protect) {
      for (const cell of holeCells) {
        if (protect[cell]) {
          protectedHole = true;
          break;
        }
      }
    }
    if (protectedHole) continue;
    const value = ringFillValue(data, holeCells, width, height, threshold);
    for (const cell of holeCells) {
      data[cell] = Math.max(data[cell], value);
      binary[cell] = 1;
    }
    stats.holesFilled += 1;
    stats.filledCells += holeCells.length;
  }

  // 3. One- or two-cell breaks on the boundary.
  closeBinary(binary, width, height, protect, closeRadius, stats);
  // 4. Sync the two representations: the binarised map is what the passes edited
  //    (fills, closings and removed islands), and every change has to reach the
  //    coverage the caller consumes. A protected cell is never written.
  for (let index = 0; index < cells; index++) {
    if (protect && protect[index]) continue;
    if (binary[index] && data[index] < threshold) data[index] = 1;
    else if (!binary[index] && data[index] >= threshold) data[index] = 0;
  }

  return { data, stats };
}

/** Convenience: a protected-cell predicate from the object's − hints. */
export function coverageOfStrokeMask(values: Float32Array, threshold = 0.35): Uint8Array {
  const protect = new Uint8Array(values.length);
  for (let index = 0; index < values.length; index++) {
    if (values[index] >= threshold) protect[index] = 1;
  }
  return protect;
}
