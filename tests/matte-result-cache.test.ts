import { beforeEach, describe, expect, it } from 'vitest';
import {
  MATTE_RESULT_CACHE_LIMIT,
  clearMatteResults,
  dropMatteResults,
  matteResultCacheSize,
  matteResultKey,
  readMatteResult,
  writeMatteResult,
} from '../src/engine/optical/matteResultCache';

/**
 * P0.1 item 8 — a valid matte for the same photo and model is reused, so the
 * model only runs again on an explicit Regenerate.
 */

const result = (seed: number) => ({
  alpha: Uint8Array.from([seed, seed, seed, seed]),
  lowAlpha: Uint8Array.from([seed]),
  width: 2,
  height: 2,
  lowSize: 1,
});

beforeEach(() => clearMatteResults());

describe('matte result cache', () => {
  it('keys a result by photo and model', () => {
    expect(matteResultKey('photo-1', 'u2netp-320-fp32-compat')).toBe('photo-1|u2netp-320-fp32-compat');
    expect(matteResultKey(null, 'x')).toBe('none|x');
  });

  it('returns a stored result for the same photo and model only', () => {
    writeMatteResult('photo-1', 'u2netp-320-fp32-compat', result(9));

    expect(readMatteResult('photo-1', 'u2netp-320-fp32-compat')?.alpha).toEqual(Uint8Array.from([9, 9, 9, 9]));
    // Different model or photo is a miss: quality paths never mix.
    expect(readMatteResult('photo-1', 'birefnet-lite-512-fp16')).toBeNull();
    expect(readMatteResult('photo-2', 'u2netp-320-fp32-compat')).toBeNull();
    expect(readMatteResult(null, 'u2netp-320-fp32-compat')).toBeNull();
  });

  it('ignores empty alphas and keeps the newest entry per key', () => {
    expect(
      writeMatteResult('photo-1', 'm', { alpha: new Uint8Array(0), lowAlpha: new Uint8Array(0), width: 0, height: 0, lowSize: 0 }),
    ).toBeNull();
    writeMatteResult('photo-1', 'm', result(1));
    writeMatteResult('photo-1', 'm', result(2));
    expect(readMatteResult('photo-1', 'm')?.alpha[0]).toBe(2);
    expect(matteResultCacheSize()).toBe(1);
  });

  it('drops the oldest photos beyond the limit', () => {
    for (let index = 0; index < MATTE_RESULT_CACHE_LIMIT + 2; index++) {
      writeMatteResult(`photo-${index}`, 'm', result(index));
    }
    expect(matteResultCacheSize()).toBe(MATTE_RESULT_CACHE_LIMIT);
    expect(readMatteResult('photo-0', 'm')).toBeNull();
    expect(readMatteResult(`photo-${MATTE_RESULT_CACHE_LIMIT + 1}`, 'm')).not.toBeNull();
  });

  it('drops every result of one photo on Clear subject', () => {
    writeMatteResult('photo-1', 'a', result(1));
    writeMatteResult('photo-1', 'b', result(2));
    writeMatteResult('photo-2', 'a', result(3));

    dropMatteResults('photo-1');

    expect(readMatteResult('photo-1', 'a')).toBeNull();
    expect(readMatteResult('photo-1', 'b')).toBeNull();
    expect(readMatteResult('photo-2', 'a')).not.toBeNull();
  });
});
