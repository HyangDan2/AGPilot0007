/** Owns one color render target (texture + framebuffer) with explicit release. */
export class RenderTarget {
  private texture: WebGLTexture | null = null;
  private framebuffer: WebGLFramebuffer | null = null;
  private key = '';
  private mipLevels = 0;

  constructor(private gl: WebGL2RenderingContext, private requireFloat = false) {}

  get exists(): boolean {
    return this.texture !== null;
  }

  get colorTexture(): WebGLTexture | null {
    return this.texture;
  }

  get handle(): WebGLFramebuffer | null {
    return this.framebuffer;
  }

  /** Optical targets require RGBA16F. Other callers retain their existing fallback. */
  ensure(width: number, height: number, mipLevels = 0): WebGLTexture {
    const gl = this.gl;
    const key = `${width}x${height}:${mipLevels}`;
    if (this.texture && this.framebuffer && this.key === key) return this.texture;

    this.dispose();
    const floating = !!gl.getExtension('EXT_color_buffer_float');
    if (this.requireFloat && !floating) throw new Error('RGBA16F color rendering is unavailable');
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    try {
      if (!texture || !framebuffer) throw new Error('Color target could not be allocated');
      this.withTexture(texture, () => {
        const format = floating ? gl.RGBA16F : gl.RGBA8;
        if (this.requireFloat) {
          gl.texStorage2D(gl.TEXTURE_2D, mipLevels + 1, format, width, height);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, gl.RGBA,
            floating ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, mipLevels);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Color target could not be allocated: incomplete framebuffer');
      }
    } catch (error) {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
      throw error;
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    }

    this.texture = texture;
    this.framebuffer = framebuffer;
    this.key = key;
    this.mipLevels = mipLevels;
    return texture;
  }

  /** Called before replacing level 0. Until published, only level 0 is sampled. */
  invalidateMips(): void {
    this.setMipFilter(false);
  }

  setMipFilter(valid: boolean): void {
    if (!this.texture || this.mipLevels === 0) return;
    this.withTexture(this.texture, () => {
      const gl = this.gl;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, valid ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    });
  }

  generateMips(): boolean {
    if (!this.texture || !this.mipLevels) return false;
    const gl = this.gl;
    return this.withTexture(this.texture, () => {
      gl.generateMipmap(gl.TEXTURE_2D);
      return gl.getError() === gl.NO_ERROR;
    });
  }

  private withTexture<T>(texture: WebGLTexture, action: () => T): T {
    const gl = this.gl;
    const unit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    gl.activeTexture(gl.TEXTURE0 + (gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number) - 1);
    const previous = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    try {
      return action();
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, previous);
      gl.activeTexture(unit);
    }
  }

  dispose(): void {
    if (this.texture) this.gl.deleteTexture(this.texture);
    if (this.framebuffer) this.gl.deleteFramebuffer(this.framebuffer);
    this.texture = null;
    this.framebuffer = null;
    this.key = '';
    this.mipLevels = 0;
  }
}
