import { describe, expect, it } from 'vitest';
import { RenderTarget } from '../src/engine/renderer/renderTarget';

/**
 * WO-HF-04 UAT-E regression: allocating a render target used to bind its new
 * texture on whichever sampler unit happened to be active. The local mask stage
 * leaves the last mask unit active, so enabling Lens Blur (which allocates its
 * scene target after the graded pass) replaced the mask texture with an empty
 * one and the local adjustment silently disappeared from the frame.
 *
 * The allocator now binds on a scratch unit (the highest one) and restores the
 * caller's active unit, so a mask stage and a lens pass can coexist.
 */
function fakeGl(options: { units?: number; failFramebuffer?: boolean } = {}) {
  const calls: string[] = [];
  let active = 0x84C0; // TEXTURE0
  const gl: Record<string, unknown> = {
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    ACTIVE_TEXTURE: 0x84e0,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    RGBA: 6408,
    RGBA8: 32856,
    RGBA16F: 34842,
    UNSIGNED_BYTE: 5121,
    HALF_FLOAT: 5131,
    TEXTURE_MIN_FILTER: 10241,
    TEXTURE_MAG_FILTER: 10240,
    TEXTURE_WRAP_S: 10242,
    TEXTURE_WRAP_T: 10243,
    LINEAR: 9729,
    CLAMP_TO_EDGE: 33071,
    FRAMEBUFFER: 36160,
    COLOR_ATTACHMENT0: 36064,
    FRAMEBUFFER_COMPLETE: 36053,
    getParameter: (name: number) => {
      if (name === 0x84e0) return active;
      if (name === 0x8872) return options.units ?? 16;
      return 0;
    },
    activeTexture: (unit: number) => {
      active = unit;
      calls.push(`activeTexture:${unit - 0x84c0}`);
    },
    bindTexture: () => calls.push(`bindTexture@${active - 0x84c0}`),
    createTexture: () => ({ id: 'texture' }),
    createFramebuffer: () => ({ id: 'framebuffer' }),
    bindFramebuffer: () => undefined,
    texImage2D: () => undefined,
    texParameteri: () => undefined,
    framebufferTexture2D: () => undefined,
    checkFramebufferStatus: () => (options.failFramebuffer ? 0 : 36053),
    deleteTexture: () => undefined,
    deleteFramebuffer: () => undefined,
    getExtension: () => null,
  };
  return { gl, calls, activeUnit: () => active - 0x84c0 };
}

describe('WO-HF-04 render target allocation', () => {
  it('allocates on the scratch unit and restores the caller’s active unit', () => {
    const { gl, calls, activeUnit } = fakeGl({ units: 16 });
    // The local stage leaves a mask unit active.
    (gl as unknown as WebGL2RenderingContext).activeTexture(0x84c0 + 5);
    calls.length = 0;

    const target = new RenderTarget(gl as unknown as WebGL2RenderingContext);
    target.ensure(64, 64);

    // Every bind happened on the scratch unit (16 - 1 = 15), never on unit 5.
    expect(calls.filter((call) => call.startsWith('bindTexture'))).toEqual(['bindTexture@15', 'bindTexture@15']);
    expect(calls.some((call) => call === 'bindTexture@5')).toBe(false);
    // The caller keeps the unit it was using.
    expect(activeUnit()).toBe(5);
  });

  it('reuses the allocation for the same size and reallocates for a new one', () => {
    const { gl, calls } = fakeGl({ units: 8 });
    const target = new RenderTarget(gl as unknown as WebGL2RenderingContext);
    target.ensure(32, 32);
    const afterFirst = calls.length;
    target.ensure(32, 32);
    expect(calls.length).toBe(afterFirst);
    target.ensure(48, 32);
    expect(calls.length).toBeGreaterThan(afterFirst);
  });

  it('throws and leaks nothing when the framebuffer cannot complete', () => {
    const { gl } = fakeGl({ units: 8, failFramebuffer: true });
    const target = new RenderTarget(gl as unknown as WebGL2RenderingContext);
    expect(() => target.ensure(32, 32)).toThrow(/could not be allocated/);
    expect(target.exists).toBe(false);
  });
});
