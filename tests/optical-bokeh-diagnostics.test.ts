import { describe, expect, it } from 'vitest';
import { outerEdge } from '../tools/hf0611/bokehDiagnostics';
import { bokehEdgeWidth } from '../tools/hf061/metrics';

const size = 97;
const center = size >> 1;
function ramp(darkCenter: boolean): Float32Array {
  const image = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const distance = Math.hypot(x - center, y - center);
    const value = darkCenter && distance < 1 ? 0 : Math.max(0, Math.min(1, (24 - distance) / 8));
    image.fill(value, (y * size + x) * 4, (y * size + x) * 4 + 3);
  }
  return image;
}

describe('outer bokeh edge diagnostic', () => {
  it('recovers a known 10–90% width when the center pixel is unlit', () => {
    const pixels = ramp(true);
    expect(bokehEdgeWidth(pixels, size, size, center, center)).toBe(0);
    const diagnostic = outerEdge(pixels, size, size, center, center, 20);
    expect(diagnostic.status).toBe('valid');
    if (diagnostic.status === 'valid') {
      expect(Math.abs(diagnostic.width - 6.4)).toBeLessThan(0.25);
    }
    expect(diagnostic).toEqual(outerEdge(ramp(false), size, size, center, center, 20));
  });

  it('reports an empty core or a non-decaying image as invalid', () => {
    const pixels = new Float32Array(size * size * 4);
    expect(outerEdge(pixels, size, size, center, center, 20)).toMatchObject({ status: 'invalid', reason: 'dark-core' });
    expect(outerEdge(pixels.fill(1), size, size, center, center, 20)).toMatchObject({
      status: 'invalid', reason: 'missing-crossing',
    });
  });
});
