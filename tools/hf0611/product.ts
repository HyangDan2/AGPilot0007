import { WebGL2FilmRenderer } from '../../src/engine/renderer/webglRenderer';
import { RenderTarget } from '../../src/engine/renderer/renderTarget';
import { LENS_BLUR_DEFAULTS, type LensBlurPlan } from '../../src/engine/contracts/lensBlur';
import { apertureFromState, apertureTapWeights, planLensBlur, psfTextureData, suggestTaps } from '../../src/engine/optical/lensBlur';
import { loadCubeLut } from '../../src/engine/color/lutLoader';
import { DEFAULT_ADJUSTMENTS } from '../../src/types/film';

type Pattern = 'equal' | 'flat' | 'red-green' | 'black-white' | 'hair' | 'grid' | 'impulse' | 'forest' | 'desert';
export type Mode = 'subject' | 'depth-plate' | 'depth' | 'depth-no-matte';
export interface Sample {
  pattern: Pattern;
  mode?: Mode;
  width?: number;
  height?: number;
  quality?: 'preview' | 'export';
  blades?: number;
  radius?: number;
  lut?: boolean;
  grain?: number;
  exposure?: number;
  photo?: string;
  mattePhoto?: string;
  smallCoc?: boolean;
  sameDepth?: boolean;
  tile?: { x: number; y: number; width: number; height: number };
}

function fixture(options: Sample, width: number, height: number) {
  const rgba = new Uint8Array(width * height * 4);
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const split = x < Math.floor(width / 2);
      const hair = split || (x < width * 0.65 && y % 7 === 1);
      const foreground = options.pattern === 'hair' ? hair : split;
      let rgb = [0, 0, 0];
      switch (options.pattern) {
        case 'equal': rgb.fill(x % 2 * 255); break;
        case 'flat': rgb.fill(128); break;
        case 'red-green':
        case 'hair': rgb = foreground ? [255, 0, 0] : [0, 255, 0]; break;
        case 'black-white': rgb.fill(foreground ? 0 : 255); break;
        case 'grid': rgb.fill((Math.floor(x / 3) + Math.floor(y / 4)) % 2 ? 236 : 24); break;
        case 'forest': {
          const noise = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
          const leaf = 80 + (noise - Math.floor(noise)) * 110 + 32 * Math.sin(x * 1.7 + y / 4);
          rgb = [leaf * 0.64, leaf, leaf * 0.53];
          break;
        }
        case 'desert': {
          const ripple = 165 + 48 * Math.sin(y * 1.6 + x * 0.32 + Math.sin(x / 18) * 2);
          rgb = [ripple, ripple * 0.76, ripple * 0.42];
          break;
        }
        case 'impulse': rgb.fill(x === (width >> 1) && y === (height >> 1) ? 255 : 0); break;
      }
      rgba.set([...rgb, 255], i * 4);
      alpha[i] = options.pattern !== 'equal' && foreground ? 255 : 0;
    }
  }
  return { rgba, alpha };
}

export async function createProduct() {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const renderer = new WebGL2FilmRenderer(canvas);
  const gl = canvas.getContext('webgl2')!;
  if (!renderer.isReady() || !gl) throw new Error('Product WebGL2 renderer unavailable');
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const environment = {
    browser: navigator.userAgent,
    vendor: info && gl.getParameter(info.UNMASKED_VENDOR_WEBGL),
    renderer: info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
  };

  async function prepare(options: Sample) {
    const width = options.width ?? 259;
    const height = options.height ?? 193;
    const tile = options.tile;
    canvas.width = tile?.width ?? width;
    canvas.height = tile?.height ?? height;
    const { rgba, alpha } = fixture(options, width, height);
    if (options.photo) {
      const response = await fetch(options.photo);
      if (!response.ok) throw new Error(`Photo unavailable: ${response.status}`);
      const photo = await createImageBitmap(await response.blob());
      const source = new OffscreenCanvas(width, height);
      const context = source.getContext('2d')!;
      context.drawImage(photo, 0, 0, width, height);
      rgba.set(context.getImageData(0, 0, width, height).data);
      photo.close();
    }
    if (options.mattePhoto) {
      const response = await fetch(options.mattePhoto);
      if (!response.ok) throw new Error(`Matte unavailable: ${response.status}`);
      const matte = await createImageBitmap(await response.blob());
      const matteCanvas = new OffscreenCanvas(width, height);
      const context = matteCanvas.getContext('2d')!;
      context.drawImage(matte, 0, 0, width, height);
      const values = context.getImageData(0, 0, width, height).data;
      for (let i = 0; i < alpha.length; i++) alpha[i] = values[i * 4];
      matte.close();
    }
    function upload() {
      if (tile) {
        const crop = new Uint8Array(tile.width * tile.height * 4);
        for (let y = 0; y < tile.height; y++) {
          const offset = ((tile.y + y) * width + tile.x) * 4;
          crop.set(rgba.subarray(offset, offset + tile.width * 4), y * tile.width * 4);
        }
        renderer.setImage(crop, tile.width, tile.height);
      } else {
        renderer.setImage(rgba, width, height);
      }
    }
    const lut = options.lut ? await loadCubeLut('/luts/FS-001_VAERN.cube') : null;
    const mode = options.mode ?? 'depth-no-matte';
    const quality = options.quality ?? 'export';
    const state = { ...LENS_BLUR_DEFAULTS, enabled: true, quality, aperture: 1.4, bladeCount: options.blades ?? 6 };
    const base = planLensBlur(state, { width, height }, { maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) }, { width, height, data: alpha });
    if (!base) throw new Error('Could not generate product tap plan');
    const gatherWidth = tile?.width ?? base.width;
    const gatherHeight = tile?.height ?? base.height;
    const depth = new Float32Array(gatherWidth * gatherHeight).fill(1);
    const isBoundary = ['hair', 'red-green', 'black-white'].includes(options.pattern);
    if (isBoundary && !options.sameDepth && mode !== 'subject') {
      for (let y = 0; y < gatherHeight; y++) for (let x = 0; x < gatherWidth; x++) {
        const xx = tile ? tile.x + x : Math.floor((x + 0.5) * width / gatherWidth);
        if (xx < (width >> 1)) depth[y * gatherWidth + x] = 0.70;
      }
    }
    if (mode === 'subject' && options.mattePhoto) {
      for (let y = 0; y < gatherHeight; y++) for (let x = 0; x < gatherWidth; x++) {
        const ax = Math.floor((x + 0.5) * width / gatherWidth);
        const ay = Math.floor((y + 0.5) * height / gatherHeight);
        depth[y * gatherWidth + x] = 1 - alpha[ay * width + ax] / 255;
      }
    }
    const radius = options.smallCoc ? 0 : options.radius ?? 26;
    const fullRadius = options.radius ?? 26;
    const tapBudget = suggestTaps(fullRadius / Math.min(width, height), Math.min(base.width, base.height), quality);
    const taps = apertureTapWeights(apertureFromState(state), tapBudget);
    const plan: LensBlurPlan = {
      ...base, width: gatherWidth, height: gatherHeight,
      taps: taps.length, tapCount: taps.length, psf: psfTextureData(taps),
      maxCocShortSide: radius / Math.min(canvas.width, canvas.height), maxCocPx: radius,
      focusPlane: 0, focusRange: 0, falloff: 1, depth,
      depthMode: mode === 'subject' ? 'subject' : 'depth',
      guardBand: 0.08, guardStrength: mode === 'subject' ? 0 : 1,
      alpha: mode === 'depth-no-matte' ? null : { width, height, data: alpha },
      alphaMode: mode !== 'depth-no-matte',
      alphaComposite: mode === 'subject',
      plateMode: mode === 'subject' || mode === 'depth-plate',
      alphaGuard: mode === 'subject' ? 0 : 1,
      alphaRect: tile ? [tile.x / width, 1 - (tile.y + tile.height) / height,
        (tile.x + tile.width) / width, 1 - tile.y / height] : undefined,
    };
    const settings = {
      compareMode: 'none' as const,
      splitPos: 0.5,
      adjustments: {
        ...DEFAULT_ADJUSTMENTS, filmStrength: lut ? 100 : 0, grain: options.grain ?? 0,
        exposure: options.exposure ?? 0,
      },
      tile: tile && { ...tile, frameWidth: width, frameHeight: height },
    };
    function load() {
      upload();
      if (lut) renderer.setLut(lut);
    }
    load();
    return {
      plan, rgba, load,
      render: (active: LensBlurPlan | null = plan) => renderer.render({ ...settings, lensStage: active }),
    };
  }

  function renderOffscreenFallback(operation: () => void, failCustom = false): number {
    const generateMipmap = gl.generateMipmap;
    const blitFramebuffer = gl.blitFramebuffer;
    let attempts = 0;
    // Generate an actual WebGL error so the production error handling runs.
    gl.generateMipmap = function () {
      attempts++;
      generateMipmap.call(gl, gl.TEXTURE_3D + 100000);
    };
    if (failCustom) gl.blitFramebuffer = function () {
      blitFramebuffer.call(gl, 0, 0, 1, 1, 0, 0, 1, 1, gl.COLOR_BUFFER_BIT, gl.LINEAR + 100000);
    };
    try {
      operation();
    } finally {
      gl.generateMipmap = generateMipmap;
      gl.blitFramebuffer = blitFramebuffer;
    }
    return attempts;
  }

  return { canvas, renderer, gl, environment, prepare, renderOffscreenFallback };
}

// Test instrumentation uses a float output target only for pre-encoding readback.
export { RenderTarget };

declare global {
  interface Window { opticalProduct: { createProduct: typeof createProduct; RenderTarget: typeof RenderTarget } }
}
window.opticalProduct = { createProduct, RenderTarget };
