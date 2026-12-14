/** CPU-only reference geometry. Coordinates use pixel centers and image-down Y. */
export interface Point { x: number; y: number }
export type Polygon = readonly Point[];
export interface Aperture { radius: number; blades: number; rotation: number; center: Point }
export interface Rectangle { left: number; top: number; right: number; bottom: number }

export function apertureVertices(aperture: Aperture): Polygon {
  // A 192-gon differs in area from a circle by 0.018%; circle calibration
  // checks against pi*r² and against the independent analytic-disk sampler.
  const count = aperture.blades || 192;
  return Array.from({ length: count }, (_, i) => {
    const a = aperture.rotation + i * 2 * Math.PI / count;
    return {
      x: aperture.center.x + aperture.radius * Math.cos(a),
      y: aperture.center.y + aperture.radius * Math.sin(a),
    };
  });
}

export function area(polygon: Polygon): number {
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    sum += a.x * b.y - a.y * b.x;
  }
  return Math.abs(sum) * 0.5;
}

/** Retain the half-plane n·p <= limit. Boundary vertices have zero area. */
export function clipPlane(polygon: Polygon, nx: number, ny: number, limit: number): Polygon {
  if (!polygon.length) return polygon;
  const out = [];
  let previous = polygon[polygon.length - 1];
  let before = previous.x * nx + previous.y * ny - limit;
  for (const point of polygon) {
    const after = point.x * nx + point.y * ny - limit;
    if ((before < 0) !== (after < 0)) {
      const fraction = before / (before - after);
      out.push({
        x: previous.x + fraction * (point.x - previous.x),
        y: previous.y + fraction * (point.y - previous.y),
      });
    }
    if (after <= 0) out.push(point);
    previous = point;
    before = after;
  }
  return out;
}

export function clipRectangle(polygon: Polygon, { left, top, right, bottom }: Rectangle): Polygon {
  return clipPlane(clipPlane(clipPlane(clipPlane(polygon, 1, 0, right), -1, 0, -left), 0, 1, bottom), 0, -1, -top);
}

export function bounds(polygon: Polygon): Rectangle {
  return polygon.reduce((b, p) => ({
    left: Math.min(b.left, p.x), top: Math.min(b.top, p.y),
    right: Math.max(b.right, p.x), bottom: Math.max(b.bottom, p.y),
  }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
}

export function rectangle({ left, top, right, bottom }: Rectangle): Polygon {
  return [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
}

export function apertureRadius(a: Aperture, angle: number): number {
  if (!a.blades) return a.radius;
  const sector = 2 * Math.PI / a.blades;
  const local = ((angle - a.rotation) % sector + sector) % sector;
  return a.radius * Math.cos(sector / 2) / Math.cos(local - sector / 2);
}

export interface Support { polygon: Polygon; density: number }

/** Integrate each represented support over a pixel square before normalizing. */
export function rasterize(supports: readonly Support[], size: number): Float64Array {
  const pixels = new Float64Array(size * size);
  let integral = 0;
  for (const support of supports) {
    const b = bounds(support.polygon);
    for (let y = Math.max(0, Math.ceil(b.top - 0.5)); y <= Math.min(size - 1, Math.floor(b.bottom + 0.5)); y++) {
      for (let x = Math.max(0, Math.ceil(b.left - 0.5)); x <= Math.min(size - 1, Math.floor(b.right + 0.5)); x++) {
        const contribution = support.density * area(clipRectangle(support.polygon, {
          left: x - 0.5, top: y - 0.5, right: x + 0.5, bottom: y + 0.5,
        }));
        pixels[y * size + x] += contribution;
        integral += contribution;
      }
    }
  }
  if (!(integral > 0)) throw new Error('Empty aperture kernel');
  return pixels.map(value => value / integral);
}

export function voronoi(polygon: Polygon, sites: readonly Point[]): Polygon[] {
  return sites.map((p, index) => sites.reduce((cell, q, j) => {
    if (j === index) return cell;
    const dx = q.x - p.x, dy = q.y - p.y;
    return clipPlane(cell, dx, dy, dx * (p.x + q.x) / 2 + dy * (p.y + q.y) / 2);
  }, polygon));
}

/** Midline rectangles with separately calibrated clipped-strip energy. */
export function stripeSupports(polygon: Polygon, count: number, rimDense = false): Support[] {
  const { left, top, right, bottom } = bounds(polygon);
  const edge = (i: number) => top + (bottom - top) * (rimDense ? (1 - Math.cos(Math.PI * i / count)) / 2 : i / count);
  return Array.from({ length: count }, (_, index) => {
    const y = edge(index), end = edge(index + 1);
    const middle = (y + end) / 2;
    const segment = bounds(clipRectangle(polygon, { left, right, top: middle, bottom: middle }));
    const rect = rectangle({ left: segment.left, right: segment.right, top: y, bottom: end });
    const strip = clipRectangle(polygon, { left, right, top: y, bottom: end });
    return { polygon: rect, density: area(strip) / area(rect) };
  });
}

/** Independent R3 rasterization. Subsamples are centered on each pixel square. */
export function sampledAperture(a: Aperture, size: number, samples: number): Float64Array {
  const pixels = new Float64Array(size * size);
  let total = 0;
  const { left, top, right, bottom } = bounds(apertureVertices(a));
  for (let y = Math.max(0, Math.ceil(top - 0.5)); y <= Math.min(size - 1, Math.floor(bottom + 0.5)); y++) {
    for (let x = Math.max(0, Math.ceil(left - 0.5)); x <= Math.min(size - 1, Math.floor(right + 0.5)); x++) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
        const dx = x - a.center.x + (sx + 0.5) / samples - 0.5;
        const dy = y - a.center.y + (sy + 0.5) / samples - 0.5;
        if (Math.hypot(dx, dy) <= apertureRadius(a, Math.atan2(dy, dx))) hits++;
      }
      pixels[y * size + x] = hits;
      total += hits;
    }
  }
  if (total === 0) throw new Error('Empty sampled aperture');
  return pixels.map(value => value / total);
}
