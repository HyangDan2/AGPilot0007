import { RenderTarget } from './renderTarget';

const VERTEX = `#version 300 es
void main() {
  vec2 point = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(point * 2.0 - 1.0, 0.0, 1.0);
}`;

// Exact area box on NPOT levels. A scene carries linear RGB and image alpha.
// A plate carries linear RGB times validity and validity. These four channels
// can be averaged directly, and only the plate consumer divides by validity.
const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_source;
uniform int u_level;
uniform vec2 u_destination_size;
out vec4 result;
void main() {
  ivec2 size = textureSize(u_source, u_level);
  vec2 scale = vec2(size) / u_destination_size;
  // At a 2:1 (or unchanged) extent, a texel-centered bilinear fetch is
  // exactly the area box. Odd reductions use explicit area weights below.
  if (all(lessThanEqual(scale, vec2(2.0))) && all(equal(scale, floor(scale)))) {
    result = textureLod(u_source, gl_FragCoord.xy / u_destination_size, float(u_level));
    return;
  }
  vec2 lo = floor(gl_FragCoord.xy) * scale;
  vec2 hi = (floor(gl_FragCoord.xy) + 1.0) * scale;
  ivec2 start = ivec2(floor(lo));
  vec4 sum = vec4(0.0);
  for (int y = 0; y < 3; y++) {
    for (int x = 0; x < 3; x++) {
      ivec2 p = start + ivec2(x, y);
      vec2 weight = max(vec2(0.0), min(hi, vec2(p + 1)) - max(lo, vec2(p)));
      sum += weight.x * weight.y * texelFetch(u_source, min(p, size - 1), u_level);
    }
  }
  result = sum / (scale.x * scale.y);
}`;

export class LinearMipDownsample {
  private scratch: RenderTarget;
  private scratchWidth = 0;
  private scratchHeight = 0;
  private program: WebGLProgram | null = null;
  private destination: WebGLFramebuffer | null = null;
  private read: WebGLFramebuffer | null = null;
  private level: WebGLUniformLocation | null = null;
  private size: WebGLUniformLocation | null = null;

  constructor(private gl: WebGL2RenderingContext) {
    this.scratch = new RenderTarget(gl, true);
  }

  private ensureAreaProgram(): void {
    if (this.program) return;
    const gl = this.gl;
    const vertex = gl.createShader(gl.VERTEX_SHADER);
    const fragment = gl.createShader(gl.FRAGMENT_SHADER);
    const program = gl.createProgram();
    try {
      if (!vertex || !fragment || !program) throw new Error('Could not allocate mip downsample');
      gl.shaderSource(vertex, VERTEX);
      gl.shaderSource(fragment, FRAGMENT);
      gl.compileShader(vertex);
      gl.compileShader(fragment);
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) ?? 'Mip downsample shader failed');
      }
      this.level = gl.getUniformLocation(program, 'u_level');
      this.size = gl.getUniformLocation(program, 'u_destination_size');
      this.program = program;
    } catch (error) {
      gl.deleteProgram(program);
      throw error;
    } finally {
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
    }
  }

  private bindAreaScratch(width: number, height: number): void {
    this.ensureAreaProgram();
    const scratchWidth = Math.max(this.scratchWidth, width, 1);
    const scratchHeight = Math.max(this.scratchHeight, height, 1);
    this.scratch.ensure(scratchWidth, scratchHeight);
    this.scratchWidth = scratchWidth;
    this.scratchHeight = scratchHeight;
    this.gl.useProgram(this.program);
  }

  /** Uniform reductions need only a blit; allocate the shader and scratch on demand. */
  build(texture: WebGLTexture, width: number, height: number, levels: number): void {
    const gl = this.gl;
    this.destination ??= gl.createFramebuffer();
    this.read ??= gl.createFramebuffer();
    if (!this.destination || !this.read) throw new Error('Could not allocate mip transfer framebuffers');
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Explicit nonzero texelFetch levels require mipmap filtering on WebGL.
    // The immutable storage is complete, and only previous levels are read.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    try {
      let allowNativeTail = width % (2 ** levels) !== 0 || height % (2 ** levels) !== 0;
      for (let level = 1; level <= levels; level++) {
        const w = Math.max(1, width >> level);
        const h = Math.max(1, height >> level);
        const srcWidth = Math.max(1, width >> (level - 1));
        const srcHeight = Math.max(1, height >> (level - 1));
        // A linear 2:1 blit averages the same four texels as the shader.
        // Read and draw attach distinct mip images of the same float texture.
        if ((srcWidth === w || srcWidth === 2 * w) && (srcHeight === h || srcHeight === 2 * h) &&
            this.blitEvenLevel(texture, level, srcWidth, srcHeight, w, h)) continue;

        this.bindAreaScratch(w, h);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.scratch.handle);
        gl.viewport(0, 0, w, h);
        gl.uniform1i(this.level, level - 1);
        gl.uniform2f(this.size, w, h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.scratch.handle);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.destination);
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level);
        if (gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error(`Incomplete mip framebuffer at level ${level}`);
        }
        gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        // The area-filtered level is a valid base for native generation once
        // every remaining reduction is exactly 2:1. Do not reuse this path
        // when an even pyramid already failed native generation.
        const tailDivisor = 2 ** (levels - level);
        if (allowNativeTail && tailDivisor > 1 && w % tailDivisor === 0 && h % tailDivisor === 0) {
          gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
          if (gl.getError() !== gl.NO_ERROR) throw new Error('RGBA16F mip downsample failed');
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, level);
          let generated;
          try {
            gl.generateMipmap(gl.TEXTURE_2D);
            generated = gl.getError() === gl.NO_ERROR;
          } finally {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
          }
          if (generated) break;
          allowNativeTail = false;
        }
      }
      if (gl.getError() !== gl.NO_ERROR) throw new Error('RGBA16F mip downsample failed');
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.read);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.destination);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  private blitEvenLevel(
    texture: WebGLTexture, level: number, srcWidth: number, srcHeight: number, width: number, height: number,
  ): boolean {
    const gl = this.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.read);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level - 1);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.destination);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level);
    if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE ||
        gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return false;
    gl.blitFramebuffer(0, 0, srcWidth, srcHeight, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    return gl.getError() === gl.NO_ERROR;
  }

  dispose(): void {
    this.scratch.dispose();
    this.gl.deleteProgram(this.program);
    this.gl.deleteFramebuffer(this.destination);
    this.gl.deleteFramebuffer(this.read);
  }
}
