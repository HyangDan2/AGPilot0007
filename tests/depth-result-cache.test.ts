import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEPTH_RESULT_CACHE_LIMIT,
  clearDepthResults,
  depthResultCacheSize,
  dropDepthResults,
  readDepthResult,
  writeDepthResult,
} from '../src/engine/optical/depthResultCache';
import type { DepthField } from '../src/engine/optical/depthInference';

/** WO-HF-02 · WO-04 — inference is per photo, not per edit. */
describe('depth result cache', () => {
  const field = (value: number): DepthField => ({ width: 2, height: 2, data: new Float32Array(4).fill(value) });

  beforeEach(() => clearDepthResults());
  afterEach(() => clearDepthResults());

  it('keys a result by photo, model and grid', () => {
    writeDepthResult('photo-a', 'depth-anything-v2-small-q4f16', 392, field(0.2), 2000);
    expect(readDepthResult('photo-a', 'depth-anything-v2-small-q4f16', 392)?.field.data[0]).toBeCloseTo(0.2, 5);
    // A different grid or tier is a different result.
    expect(readDepthResult('photo-a', 'depth-anything-v2-small-q4f16', 336)).toBeNull();
    expect(readDepthResult('photo-a', 'depth-anything-v2-small-fp16', 392)).toBeNull();
    expect(readDepthResult('photo-b', 'depth-anything-v2-small-q4f16', 392)).toBeNull();
    expect(readDepthResult(null, 'depth-anything-v2-small-q4f16', 392)).toBeNull();
  });

  it('keeps a bounded number of photos and drops the oldest', () => {
    for (let index = 0; index < DEPTH_RESULT_CACHE_LIMIT + 2; index++) {
      writeDepthResult(`photo-${index}`, 'm', 392, field(index / 10));
    }
    expect(depthResultCacheSize()).toBe(DEPTH_RESULT_CACHE_LIMIT);
    expect(readDepthResult('photo-0', 'm', 392)).toBeNull();
    expect(readDepthResult(`photo-${DEPTH_RESULT_CACHE_LIMIT + 1}`, 'm', 392)).not.toBeNull();
  });

  it('refreshes the LRU position on read and drops every field of a photo', () => {
    writeDepthResult('a', 'm', 392, field(0.1));
    writeDepthResult('b', 'm', 392, field(0.2));
    readDepthResult('a', 'm', 392);
    writeDepthResult('c', 'm', 392, field(0.3));
    writeDepthResult('d', 'm', 392, field(0.4));
    writeDepthResult('e', 'm', 392, field(0.5));
    expect(readDepthResult('b', 'm', 392)).toBeNull();
    dropDepthResults('a');
    expect(readDepthResult('a', 'm', 392)).toBeNull();
    expect(depthResultCacheSize()).toBe(DEPTH_RESULT_CACHE_LIMIT - 1);
  });
});
