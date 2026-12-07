/** Owns one color render target (texture + framebuffer) with explicit release. */
export class RenderTarget {
  private texture: WebGLTexture | null = null;
  private framebuffer: WebGLFramebuffer | null = null;
  private key = '';

  constructor(private gl: WebGL2RenderingContext) {}

  get exists(): boolean {
    return this.texture !== null;
  }

  get colorTexture(): WebGLTexture | null {
    return this.texture;
  }

  get handle(): WebGLFramebuffer | null {
    return this.framebuffer;
  }

  /**
   * Allocates or reuses the target for the given pixel size. `mipmapped` adds a
   * filtered mip chain to the same texture (WO-HF-06.1 lens prefilter); it costs
   * +33% texture memory and nothing else, and it is opt-in so the sharpening and
   * detail targets keep their exact allocation.
   */
  ensure(width: number, height: number, mipmapped = false): WebGLTexture {
    const gl = this.gl;
    const key = `${width}x${height}${mipmapped ? ':mip' : ''}`;
    if (this.texture && this.framebuffer && this.key === key) return this.texture;

    this.dispose();
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) throw new Error('Sharpening buffer could not be allocated');

    // Allocate on a scratch unit and restore the caller's active unit: binding
    // on whatever unit happened to be active used to replace another sampler's
    // binding (the WO-HF-04 UAT-E symptom: a local mask stage vanished as soon as
    // the lens scene target allocated its texture on the mask's unit).
    const previousUnit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    const maxUnits = Math.max(1, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number);
    gl.activeTexture(gl.TEXTURE0 + (maxUnits - 1));
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const floating = !!gl.getExtension('EXT_color_buffer_float');
    gl.texImage2D(gl.TEXTURE_2D, 0, floating ? gl.RGBA16F : gl.RGBA8, width, height, 0, gl.RGBA, floating ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmapped ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
      throw new Error('Sharpening buffer could not be allocated');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // Leaving the attachment bound to an active unit while rendering into this
    // target is a feedback loop (INVALID_OPERATION, black draw).
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(previousUnit);

    this.texture = texture;
    this.framebuffer = framebuffer;
    this.key = key;
    return texture;
  }

  /**
   * Rebuilds the mip chain from level 0. Returns the highest usable level, or 0
   * when the chain cannot be built (the caller then samples level 0 only, so a
   * driver without float mip support degrades to the baseline gather instead of
   * a black frame).
   */
  generateMips(width: number, height: number): number {
    const gl = this.gl;
    if (!this.texture) return 0;
    const levels = Math.max(0, Math.floor(Math.log2(Math.max(1, Math.min(width, height)))));
    if (levels <= 0) return 0;
    try {
      const previousUnit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
      gl.activeTexture(gl.TEXTURE0 + Math.max(0, (gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number) - 1));
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.generateMipmap(gl.TEXTURE_2D);
      const error = gl.getError();
      gl.activeTexture(previousUnit);
      if (error !== gl.NO_ERROR) return 0;
      return Math.min(levels, 12);
    } catch {
      return 0;
    }
  }

  dispose(): void {
    if (this.texture) this.gl.deleteTexture(this.texture);
    if (this.framebuffer) this.gl.deleteFramebuffer(this.framebuffer);
    this.texture = null;
    this.framebuffer = null;
    this.key = '';
  }
}
