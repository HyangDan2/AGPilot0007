/**
 * HF-06.1 GPU lab — drives the product's own GLSL gather chunk in WebGL2 with
 * the same uniform contract as `WebGL2FilmRenderer.applyLensPass` (mip chain,
 * prefilter LOD, PSF texture, guard), so the measured images come from the
 * shader that ships rather than from a re-implementation.
 */
import {
  LENS_BLUR_FRAGMENT,
  PSF_PREFILTER_FOOTPRINT,
  PSF_PREFILTER_MAX_LEVEL,
  apertureFromState,
  apertureTapWeights,
  psfTextureData,
  psfCellPx,
} from '../../src/engine/optical/lensBlur';
import { LENS_BLUR_DEFAULTS } from '../../src/engine/contracts/lensBlur';

const canvas = document.getElementById('out') as HTMLCanvasElement;
const log = document.getElementById('log') as HTMLDivElement;

const VERTEX = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT = () => `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
out vec4 fragColor;
${LENS_BLUR_FRAGMENT}
void main() {
  vec2 uv = v_uv;
  vec4 scene = texture(u_q02_lens_scene, uv);
  fragColor = vec4(q02_lens_blur(scene.rgb, uv), scene.a);
}`;

interface CaseInput {
  width: number;
  height: number;
  /** RGBA float32, row-major, top-down, 0..1. */
  pixels: Float32Array;
  cocShortSide: number;
  blades: number;
  rotationDeg: number;
  taps: number;
  /** false = HF-05 baseline (no prefilter). */
  prefilter: boolean;
  highlightBoost?: number;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) || 'shader compile failed');
  }
  return shader;
}

export interface GpuRunResult {
  pixels: Float32Array;
  msMedian: number;
  msP95: number;
  mipLevels: number;
  mipMsMedian: number;
  glVendor: string;
  glRenderer: string;
}

function runCase(gl: WebGL2RenderingContext, input: CaseInput): GpuRunResult {
  const { width, height } = input;
  canvas.width = width;
  canvas.height = height;
  gl.viewport(0, 0, width, height);

  const program = gl.createProgram()!;
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT()));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || 'link failed');
  }
  gl.useProgram(program);

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const location = gl.getAttribLocation(program, 'a_pos');
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);

  // scene texture: RGBA16F when the device allows it (the renderer's format)
  const floating = !!gl.getExtension('EXT_color_buffer_float');
  const scene = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, scene);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    floating ? gl.RGBA16F : gl.RGBA8,
    width,
    height,
    0,
    gl.RGBA,
    floating ? gl.FLOAT : gl.UNSIGNED_BYTE,
    // RGBA16F accepts FLOAT uploads; HALF_FLOAT would need a Uint16 half-float
    // array, and passing Float32 with it uploads garbage (blown-out colours).
    floating ? input.pixels : quantize(input.pixels),
  );
  const mips = input.prefilter;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  let levels = 0;
  if (mips) {
    while (gl.getError() !== gl.NO_ERROR) { /* drain stale errors before the check */ }
    gl.generateMipmap(gl.TEXTURE_2D);
    if (gl.getError() === gl.NO_ERROR) {
      levels = Math.min(
        PSF_PREFILTER_MAX_LEVEL,
        Math.floor(Math.log2(Math.max(1, Math.min(width, height)))),
      );
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
  }

  const aperture = apertureFromState({
    ...LENS_BLUR_DEFAULTS,
    bladeCount: input.blades,
    rotationDeg: input.rotationDeg,
  } as never);
  const taps = apertureTapWeights(aperture, input.taps);
  const psf = psfTextureData(taps);
  // Same dy mirror the renderer applies for the scene-space v flip.
  for (let i = 1; i < psf.length; i += 4) psf[i] = -psf[i];
  const psfTexture = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, psfTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 64, 1, 0, gl.RGBA, gl.FLOAT, psf);

  const depthTexture = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, depthTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  // A flat depth field (all 1) reproduces the CPU plan's uniform CoC; with
  // use_depth = 0 the shader would fall back to the procedural radial field and
  // the GPU/CPU parity comparison would measure that difference instead.
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1, 1, 0, gl.RED, gl.FLOAT, new Float32Array([1]));
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, null);

  const uniform = (name: string) => gl.getUniformLocation(program, name);
  gl.uniform1i(uniform('u_q02_lens_scene'), 0);
  gl.uniform1i(uniform('u_q02_lens_psf'), 1);
  gl.uniform1i(uniform('u_q02_lens_depth'), 2);
  gl.uniform1i(uniform('u_q02_lens_taps'), taps.length);
  gl.uniform1i(uniform('u_q02_lens_use_depth'), 1);
  gl.uniform1i(uniform('u_q02_lens_alpha_mode'), 0);
  gl.uniform1i(uniform('u_q02_lens_alpha_composite'), 0);
  gl.uniform1i(uniform('u_q02_lens_plate_mode'), 0);
  gl.uniform1f(uniform('u_q02_lens_aspect'), width / height);
  gl.uniform1f(uniform('u_q02_lens_focus_plane'), 0);
  gl.uniform1f(uniform('u_q02_lens_focus_range'), 1);
  gl.uniform1f(uniform('u_q02_lens_falloff'), 0.05);
  gl.uniform1f(uniform('u_q02_lens_max_coc'), input.cocShortSide);
  gl.uniform4f(uniform('u_q02_lens_guard'), 0.08, 0, 0, 0);
  gl.uniform1f(uniform('u_q02_lens_highlight_boost'), input.highlightBoost ?? 0);
  gl.uniform1f(uniform('u_q02_lens_alpha_guard'), 0);
  gl.uniform4f(uniform('u_q02_lens_alpha_rect'), 0, 0, 1, 1);
  gl.uniform3f(
    uniform('u_q02_lens_prefilter'),
    Math.sqrt(Math.PI / Math.max(1, taps.length)) * PSF_PREFILTER_FOOTPRINT,
    levels,
    Math.min(width, height),
  );

  // Render into an RGBA32F target: readPixels(gl.FLOAT) is only valid on a
  // float framebuffer, and the canvas would quantise to 8 bit anyway.
  const outTexture = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE6);
  gl.bindTexture(gl.TEXTURE_2D, outTexture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const outFbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, outFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTexture, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error('float output framebuffer incomplete');
  }
  gl.viewport(0, 0, width, height);

  const mipTimings: number[] = [];
  const timings: number[] = [];
  const read = new Float32Array(width * height * 4);
  for (let frame = 0; frame < 8; frame++) {
    if (mips) {
      const mipStart = performance.now();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, scene);
      gl.generateMipmap(gl.TEXTURE_2D);
      mipTimings.push(performance.now() - mipStart);
    }
    const start = performance.now();
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, read);
    gl.finish();
    timings.push(performance.now() - start);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  // The scene texture is uploaded top-down (row 0 = image top) and sampled in
  // GL uv space (v = 0 at the bottom), so the drawn frame already matches the
  // CPU reference's top-down rows. readPixels hands back rows bottom-up, i.e.
  // in the same order the CPU buffer uses — no extra flip here.
  const pixels = read;
  const warm = timings.slice(2).sort((a, b) => a - b);
  const median = warm[Math.floor(warm.length / 2)];
  const p95 = warm[Math.min(warm.length - 1, Math.floor(warm.length * 0.95))];
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const mipSorted = mipTimings.slice(2).sort((a, b) => a - b);
  return {
    pixels,
    msMedian: median,
    msP95: p95,
    mipMsMedian: mipSorted.length ? mipSorted[Math.floor(mipSorted.length / 2)] : 0,
    mipLevels: levels,
    glVendor: debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : 'unknown',
    glRenderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : 'unknown',
  };
}

function quantize(pixels: Float32Array): Uint8Array {
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(pixels[i] * 255)));
  return out;
}

function encode(pixels: Float32Array): string {
  const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

declare global {
  interface Window {
    hf061: {
      run: (input: CaseInput) => GpuRunResult & { pixelsBase64: string };
      support: () => { webgl2: boolean; floatLinear: boolean; colorBufferFloat: boolean };
    };
  }
}

const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false, preserveDrawingBuffer: true });
if (!gl) {
  log.textContent = 'WebGL2 unavailable';
  throw new Error('WebGL2 unavailable');
}

window.hf061 = {
  run: (input) => {
    const result = runCase(gl, input);
    const encoded = { ...result, pixelsBase64: encode(result.pixels) };
    log.textContent = `mips=${result.mipLevels} median=${result.msMedian.toFixed(1)}ms p95=${result.msP95.toFixed(1)}ms\n${result.glRenderer}`;
    return encoded as never;
  },
  support: () => ({
    webgl2: true,
    floatLinear: !!gl.getExtension('OES_texture_float_linear'),
    colorBufferFloat: !!gl.getExtension('EXT_color_buffer_float'),
  }),
};
log.textContent = 'ready';
void psfCellPx;
