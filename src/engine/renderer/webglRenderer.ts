import {normalizeSharpening} from '../../types/sharpening';
import { normalizeProDevelop, isNeutralColorGrading } from '../../types/proDevelop';
import {buildRGBBaseMatrix,hasRGBBaseEdits} from '../color/rgbBase';
import { MIXER_COLORS, normalizeColorMixer, hasColorMixerEdits } from '../../types/colorMixer';
import { buildCurveTexture, CURVE_SAMPLES } from '../color/userCurves';
import { getEffectiveCamera } from '../../films/cameraEffects';
import { createDateStamp } from '../overlay/dateStamp';
import { VERTEX_SHADER_SOURCE, FRAGMENT_SHADER_SOURCE, SRGB_TRANSFER_FRAGMENT } from './shaderManager';
import {
  LENS_BLUR_FRAGMENT,
  LENS_PLATE_FRAGMENT,
  PSF_PREFILTER_FOOTPRINT,
  planPrefilterLevel,
} from '../optical/lensBlur';
import { plateRadiusPx } from '../optical/alphaMatte';
import type { LensBlurPlan } from '../contracts/lensBlur';
import { lensDepthUploadKey, shouldUploadLensDepth } from '../../components/optical/lensStageCache';
import { ParsedLut3D } from '../color/lutLoader';
import { RenderTarget } from './renderTarget';
import { LinearMipDownsample } from './linearMipDownsample';
import { prefilterBoundaryDistance } from '../optical/prefilterBoundary';
import type { RenderRequest } from '../pipeline/renderSettings';
import { recordTextureReleases, recordTextureUpload } from '../local/maskStageMetrics';
import {
  localStageAdjustmentUniforms,
  localStageBlendCode,
  localStageTextureBudget,
  type LocalStagePlan,
} from '../local/maskRaster';

/** Post-pass vertex shader; attribute locations match the shared VAO slots. */
const LENS_VERTEX_SHADER_SOURCE = `#version 300 es
layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_uv;
out vec2 v_uv;
void main() {
    v_uv = a_uv;
    gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

/**
 * The lens blur chunk samples a scene texture in its own UV space where v=0 is
 * the bottom row, while the main pass writes v=0 at the top of the target, so
 * the wrapper flips v once and gathers in scene space (mirrors gradedAt).
 */
const lensFragmentShaderSource = (): string => `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
out vec4 fragColor;
${LENS_BLUR_FRAGMENT}
${SRGB_TRANSFER_FRAGMENT}
void main() {
    vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
    vec4 scene = textureLod(u_q02_lens_scene, uv, 0.0);
    vec3 srgb = linearToSrgb(q02_lens_composite(scene.rgb, uv));
    fragColor = q02_lens_stamp(vec4(srgb, scene.a), v_uv);
}
`;

const LENS_UNIFORM_NAMES = [
  'u_q02_lens_scene', 'u_q02_lens_psf', 'u_q02_lens_depth', 'u_q02_lens_taps',
  'u_q02_lens_use_depth', 'u_q02_lens_guard_relative_depth', 'u_q02_lens_aspect', 'u_q02_lens_focus_plane',
  'u_q02_lens_focus_range', 'u_q02_lens_falloff', 'u_q02_lens_max_coc',
  'u_q02_lens_guard', 'u_q02_lens_highlight_boost', 'u_q02_lens_alpha_guard',
  'u_q02_lens_plate', 'u_q02_lens_alpha', 'u_q02_lens_alpha_rect', 'u_q02_lens_alpha_mode',
  'u_q02_lens_alpha_composite', 'u_q02_lens_plate_mode', 'u_q02_lens_prefilter',
  'u_q02_lens_plate_prefilter', 'u_q02_lens_boundary', 'u_q02_lens_boundary_scale',
  'u_q02_lens_mode',
  'u_stamp', 'u_stamp_enabled', 'u_stamp_rect', 'u_frame_size',
  'u_tile_origin', 'u_tile_size', 'u_tile_enabled',
];

const PLATE_UNIFORM_NAMES = [
  'u_q02_plate_scene', 'u_q02_plate_alpha', 'u_q02_plate_prev',
  'u_q02_plate_alpha_rect', 'u_q02_plate_texel', 'u_q02_plate_radius', 'u_q02_plate_seed',
];

/** Refine passes after the seed pass; radius grows per pass (WO-HF-01.3). */
const PLATE_REFINE_PASSES = 3;
/** The plate holds low-frequency colour only, so half resolution is enough. */
const PLATE_SCALE = 0.5;

const plateFragmentShaderSource = (): string => `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
out vec4 fragColor;
${LENS_PLATE_FRAGMENT}
void main() {
    vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
    fragColor = q02_plate_build(uv);
}
`;

export class WebGL2FilmRenderer {
  private detailTarget: RenderTarget | null = null;
  private imageWidth=1;
  private imageHeight=1;
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private imageTexture: WebGLTexture | null = null;
  private lutTexture: WebGLTexture | null = null;
  private stampTexture: WebGLTexture | null = null;
  private stampKey = '';
  private curveTexture: WebGLTexture | null = null;
  private curveKey = '';
  private curvesEnabled = false;
  private localMaskTextures: (WebGLTexture | null)[] = [];
  /** Upload identity of each bound mask texture (WO-HF-04.1 FIX-03). */
  private localMaskKeys: string[] = [];
  private localPlanMasks: HTMLCanvasElement[] = [];
  private localGroupCount = 0;
  private warnedLocalBudget = false;
  private lensSourceTarget: RenderTarget | null = null;
  private sceneMipLevels = 0;
  private plateMipLevels = 0;
  private mipDownsample: LinearMipDownsample | null = null;
  private boundaryTexture: WebGLTexture | null = null;
  private boundaryPlan: LensBlurPlan | null = null;
  private boundaryKey = '';
  private boundaryHasEdges = false;
  private mipPaths: { scene: string; plate: string } = { scene: 'off', plate: 'off' };

  get lensMipPaths(): Readonly<{ scene: string; plate: string }> {
    return this.mipPaths;
  }
  private lensPrefilterLevels = 0;
  private lensProgram: WebGLProgram | null = null;
  private lensUniforms: Record<string, WebGLUniformLocation | null> = {};
  private lensPsfTexture: WebGLTexture | null = null;
  private lensDepthTexture: WebGLTexture | null = null;
  private lensFallbackDepth: WebGLTexture | null = null;
  private lensUploadedPlan: LensBlurPlan | null = null;
  /** Identity of the depth source last uploaded (matte buffer, or the plan's own depth). */
  private lensDepthSource: unknown = null;
  private lensDepthKey = '';
  /** Plan the depth texture was uploaded for (FIX-01: mode identity). */
  private lensDepthPlan: unknown = null;
  /** Reused row-flip scratch buffers: no per-frame canvas-sized allocation. */
  private flipFloatScratch: Float32Array | null = null;
  private flipByteScratch: Uint8Array | null = null;
  private detailDisabled = false;
  /** Count/message of lens passes that fell back to the graded frame (P0 item 8). */
  private lensFailureCount = 0;
  private lensFailureMessage = '';

  /** Mip levels actually used by the last lens prefilter (0 = baseline gather). */
  get lensPrefilterMipLevels(): number {
    return this.lensPrefilterLevels;
  }

  /** How many lens passes this renderer has dropped; a rise means a fresh failure. */
  get lensFailures(): number {
    return this.lensFailureCount;
  }

  get lensFailureText(): string {
    return this.lensFailureMessage;
  }

  private noteLensFailure(message: string): void {
    this.lensFailureCount += 1;
    this.lensFailureMessage = message;
  }
  private lensDepthLinear = false;
  private lensDepthUniform = false;
  private lensPlateTargets: [RenderTarget | null, RenderTarget | null] = [null, null];
  private lensAlphaTexture: WebGLTexture | null = null;
  private lensUploadedAlpha: unknown = null;
  private lensPlateProgram: WebGLProgram | null = null;
  private lensPlateUniforms: Record<string, WebGLUniformLocation | null> = {};
  private lensPlateKey = '';
  private lensPlateSource: WebGLTexture | null = null;

  /** Cache key of the plate currently in `lensPlateSource` (diagnostics). */
  get lastPlateKey(): string {
    return this.lensPlateKey;
  }
  private stampRect = [0,0,1,1];
  private quadBuffer: WebGLBuffer | null = null;
  private currentLutSize: number = 33;
  private isContextLost = false;
  private isInitialized = false;
  private destroyed = false;

  private onContextRestoredCallback?: () => void;
  private readonly contextListeners = new AbortController();

  // Uniform locations cache
  private uniforms: Record<string, WebGLUniformLocation | null> = {};

  constructor(canvas: HTMLCanvasElement, onContextRestored?: () => void) {
    this.canvas = canvas;
    this.onContextRestoredCallback = onContextRestored;
    this.initContext();
    this.setupContextLossHandling();
  }

  public isReady(): boolean {
    return !this.destroyed && this.isInitialized && !this.isContextLost && this.gl !== null && !this.gl.isContextLost() && this.program !== null;
  }

  public getMaxTextureSize(): number {
    if (this.destroyed || !this.gl || this.isContextLost) return 4096;
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) || 4096;
  }

  public getMaxRenderbufferSize(): number {
    if (this.destroyed || !this.gl || this.isContextLost) return 4096;
    return this.gl.getParameter(this.gl.MAX_RENDERBUFFER_SIZE) || 4096;
  }

  private initContext(): boolean {
    if (this.destroyed) return false;
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });

    if (!gl) {
      console.error('WebGL2 is not supported in this browser.');
      this.isInitialized = false;
      return false;
    }

    this.gl = gl;
    this.isContextLost = false;
    this.initPipeline();
    return this.isInitialized;
  }

  private setupContextLossHandling() {
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      if (this.destroyed) return;
      console.warn('WebGL2 context lost.');
      this.isContextLost = true;
      this.isInitialized = false;
    }, { signal: this.contextListeners.signal });

    this.canvas.addEventListener('webglcontextrestored', () => {
      if (this.destroyed) return;
      console.log('WebGL2 context restored. Reinitializing pipeline...');
      this.detailTarget?.dispose();this.detailTarget=null;
      this.imageTexture = null;
      this.lutTexture = null;
      this.stampTexture = null;
      this.stampKey = '';
      this.curveTexture = null; this.curveKey = '';
      this.localMaskTextures = []; this.localMaskKeys = []; this.localPlanMasks = []; this.localGroupCount = 0;
      this.lensSourceTarget?.dispose(); this.lensSourceTarget = null;
      this.mipDownsample = null;
      this.boundaryTexture = null; this.boundaryPlan = null; this.boundaryKey = '';
      this.sceneMipLevels = 0; this.plateMipLevels = 0; this.lensPrefilterLevels = 0;
      this.mipPaths = { scene: 'off', plate: 'off' };
      this.lensProgram = null; this.lensUniforms = {};
      this.lensPsfTexture = null; this.lensDepthTexture = null; this.lensFallbackDepth = null;
      this.lensUploadedPlan = null; this.lensDepthSource = null; this.lensDepthKey = ''; this.lensDepthPlan = null;
      this.flipFloatScratch = null; this.flipByteScratch = null;
      this.lensPlateTargets[0]?.dispose(); this.lensPlateTargets[1]?.dispose();
      this.lensPlateTargets = [null, null];
      this.lensAlphaTexture = null; this.lensUploadedAlpha = null;
      this.lensPlateProgram = null; this.lensPlateUniforms = {}; this.lensPlateSource = null;
      this.initContext();
      this.onContextRestoredCallback?.();
    }, { signal: this.contextListeners.signal });
  }

  private initPipeline() {
    const gl = this.gl;
    if (!gl) return;

    // Compile Vertex Shader
    const vs = gl.createShader(gl.VERTEX_SHADER);
    if (!vs) {
      console.error('Failed to create vertex shader');
      return;
    }
    gl.shaderSource(vs, VERTEX_SHADER_SOURCE);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      console.error('Vertex shader compilation failed:', gl.getShaderInfoLog(vs));
      gl.deleteShader(vs);
      return;
    }

    // Compile Fragment Shader
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!fs) {
      console.error('Failed to create fragment shader');
      gl.deleteShader(vs);
      return;
    }
    gl.shaderSource(fs, FRAGMENT_SHADER_SOURCE);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      console.error('Fragment shader compilation failed:', gl.getShaderInfoLog(fs));
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return;
    }

    // Link Program
    const prog = gl.createProgram();
    if (!prog) {
      console.error('Failed to create shader program');
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('Shader program linking failed:', gl.getProgramInfoLog(prog));
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteProgram(prog);
      return;
    }
    this.program = prog;

    // Clean up detached shaders
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    // Cache uniforms
    const uniformNames = [
      'u_graded','u_detail_stage','u_detail','u_source_size','u_detail_mask','u_detail_fast',
      'u_image',
      'u_lut',
      'u_lut_size',
      'u_resolution',
      'u_tile_mode','u_tile_origin','u_tile_size','u_frame_size','u_lens_linear_output',
      'u_exposure',
      'u_temperature',
      'u_tint',
      'u_highlights',
      'u_shadows',
      'u_contrast',
      'u_saturation',
      'u_grain',
      'u_sharpness',
      'u_vignette',
      'u_film_strength',
      'u_compare_mode',
      'u_split_pos',
      'u_clipping',
      'u_pd_vibrance',
      'u_pd_texture',
      'u_pd_clarity',
      'u_pd_dehaze',
      'u_pd_denoise',
      'u_pd_grading_enabled',
      'u_pd_grade_shadows',
      'u_pd_grade_midtones',
      'u_pd_grade_highlights',
      'u_pd_grade_blending',
      'u_pd_grade_balance',
      'u_pd_vignette',
      'u_rgb_base_enabled','u_rgb_base_matrix','u_shadows_tint','u_mixer_enabled','u_mixer_reference','u_mix_bands[0]','u_point_count','u_point_color[0]','u_point_range[0]','u_point_shift[0]','u_mixer_visualize',
      'u_curves', 'u_curves_enabled', 'u_endpoints', 'u_seed', 'u_stamp', 'u_stamp_enabled', 'u_stamp_rect', 'u_optics', 'u_optical_samples',
      'u_q02_local_masks[0]', 'u_q02_local_group_count', 'u_q02_local_group_opacity[0]', 'u_q02_local_group_blend[0]',
      'u_q02_local_adjust_a[0]', 'u_q02_local_adjust_b[0]', 'u_q02_local_adjust_c[0]',
    ];
    for (const name of uniformNames) {
      this.uniforms[name] = gl.getUniformLocation(prog, name);
    }

    // Setup full-screen quad VAO
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    const quadBuffer = gl.createBuffer();
    this.quadBuffer = quadBuffer;
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    // x, y, u, v
    const vertices = new Float32Array([
      -1.0, -1.0, 0.0, 1.0, // bottom-left (OpenGL Y-inverted vs image coordinate)
       1.0, -1.0, 1.0, 1.0,
      -1.0,  1.0, 0.0, 0.0,
      -1.0,  1.0, 0.0, 0.0,
       1.0, -1.0, 1.0, 1.0,
       1.0,  1.0, 1.0, 0.0,
    ]);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(prog, 'a_position');
    const uvLoc = gl.getAttribLocation(prog, 'a_uv');

    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);

    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8);

    gl.bindVertexArray(null);
    this.isInitialized = true;
  }

  public setImage(imageSource: TexImageSource | ArrayBufferView, width?: number, height?: number) {
    const gl = this.gl;
    if (!gl || this.isContextLost) return;

    if (!this.imageTexture) {
      this.imageTexture = gl.createTexture();
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.imageTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    // Verify TexImageSource type to call the correct 6-argument overload
    const isDomSource =
      (typeof HTMLCanvasElement !== 'undefined' && imageSource instanceof HTMLCanvasElement) ||
      (typeof OffscreenCanvas !== 'undefined' && imageSource instanceof OffscreenCanvas) ||
      (typeof HTMLImageElement !== 'undefined' && imageSource instanceof HTMLImageElement) ||
      (typeof ImageBitmap !== 'undefined' && imageSource instanceof ImageBitmap) ||
      (typeof VideoFrame !== 'undefined' && imageSource instanceof VideoFrame);

    if (isDomSource) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        imageSource as TexImageSource
      );
    } else {
      const w = width ?? this.canvas.width;
      const h = height ?? this.canvas.height;
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        w,
        h,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        imageSource as ArrayBufferView
      );
    }

    const dom=imageSource as any;
    this.imageWidth=isDomSource?(dom.naturalWidth||dom.displayWidth||dom.width):(width||this.canvas.width);
    this.imageHeight=isDomSource?(dom.naturalHeight||dom.displayHeight||dom.height):(height||this.canvas.height);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) {
      console.error('WebGL error during setImage (texImage2D):', err);
    }
  }

  public setLut(lut: ParsedLut3D) {
    const gl = this.gl;
    if (!gl || this.isContextLost) return;

    if (!this.lutTexture) {
      this.lutTexture = gl.createTexture();
    }

    this.currentLutSize = lut.size;

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    // Upload 3D RGBA texture
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA,
      lut.size,
      lut.size,
      lut.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      lut.rgbaData
    );

    const err = gl.getError();
    if (err !== gl.NO_ERROR) {
      console.error('WebGL error during setLut (texImage3D):', err);
    }
  }

  public render(options: RenderRequest) {
    const gl = this.gl;
    if (!gl || !this.program || !this.vao || this.isContextLost || !this.isInitialized) return;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);

    // Bind textures
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.imageTexture);
    if (this.uniforms.u_image) gl.uniform1i(this.uniforms.u_image, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTexture);
    if (this.uniforms.u_lut) gl.uniform1i(this.uniforms.u_lut, 1);

    const camera = getEffectiveCamera(options.filmId, options.camera);
    const stamp = camera.dateStamp;
    // Tiled passes keep the stamp in full-frame coordinates so seams line up.
    const stampWidth = options.tile ? options.tile.frameWidth : this.canvas.width;
    const stampHeight = options.tile ? options.tile.frameHeight : this.canvas.height;
    const stampKey = JSON.stringify([stampWidth, stampHeight, stamp]);
    gl.activeTexture(gl.TEXTURE2);
    if (!this.stampTexture) {
      this.stampTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,this.stampTexture);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(4));
    }
    gl.bindTexture(gl.TEXTURE_2D,this.stampTexture);
    if (this.stampKey !== stampKey) {
      const patch = createDateStamp(stampWidth,stampHeight,stamp);
      if (patch) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
        gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,patch.canvas);
        this.stampRect = [patch.layout.x,patch.layout.y,patch.layout.width,patch.layout.height];
      }
      this.stampKey = stampKey;
    }
    gl.uniform1i(this.uniforms.u_stamp,2);
    gl.uniform1i(this.uniforms.u_stamp_enabled,stamp.enabled && !!stamp.date ? 1 : 0);
    gl.uniform4fv(this.uniforms.u_stamp_rect,this.stampRect);
    gl.uniform3f(this.uniforms.u_optics,camera.optics.glow/100,camera.optics.halation/100,camera.optics.softness/100);
    gl.uniform1i(this.uniforms.u_optical_samples,camera.optics.quality === 'high' ? 8 : 4);

    gl.activeTexture(gl.TEXTURE3);
    if (!this.curveTexture) {
      this.curveTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
    const curveKey = JSON.stringify(options.curves || null);
    if (curveKey !== this.curveKey) {
      const texture = buildCurveTexture(options.curves);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, CURVE_SAMPLES, 1, 0, gl.RGBA, gl.FLOAT, texture.data);
      this.curvesEnabled = texture.enabled; this.curveKey = curveKey;
    }
    gl.uniform1i(this.uniforms.u_curves, 3);
    gl.uniform1i(this.uniforms.u_curves_enabled, this.curvesEnabled ? 1 : 0);
    gl.uniform2f(this.uniforms.u_endpoints, (options.adjustments.blacks || 0)/100, (options.adjustments.whites || 0)/100);
    const mixer=normalizeColorMixer(options.colorMixer);
    gl.uniform1i(this.uniforms.u_rgb_base_enabled,mixer.enabled&&hasRGBBaseEdits(mixer.rgbBase)?1:0);
    gl.uniformMatrix3fv(this.uniforms.u_rgb_base_matrix,false,buildRGBBaseMatrix(mixer.rgbBase));
    gl.uniform1f(this.uniforms.u_shadows_tint,mixer.rgbBase.shadowsTint/100);
    gl.uniform1i(this.uniforms.u_mixer_enabled,hasColorMixerEdits(mixer)?1:0);
    gl.uniform1i(this.uniforms.u_mixer_reference,options.mixerReference?1:0);
    gl.uniform3fv(this.uniforms['u_mix_bands[0]'],MIXER_COLORS.flatMap(c=>[mixer.bands[c].hue/1200,mixer.bands[c].saturation/100,mixer.bands[c].luminance/100]));
    gl.uniform1i(this.uniforms.u_point_count,mixer.points.length);
    const colors=new Float32Array(24),ranges=new Float32Array(32),shifts=new Float32Array(32);
    mixer.points.forEach((p,i)=>{colors.set(p.color,i*3);ranges.set([p.range.hue/360,p.range.saturation/100,p.range.luminance/100,p.feather/100],i*4);shifts.set([p.shift.hue/200,p.shift.saturation/100,p.shift.luminance/100,p.enabled&&(p.shift.hue!==0||p.shift.saturation!==0||p.shift.luminance!==0)?1:0],i*4);});
    gl.uniform3fv(this.uniforms['u_point_color[0]'],colors);gl.uniform4fv(this.uniforms['u_point_range[0]'],ranges);gl.uniform4fv(this.uniforms['u_point_shift[0]'],shifts);
    gl.uniform1i(this.uniforms.u_mixer_visualize,options.mixerVisualize?mixer.points.findIndex(p=>p.id===options.mixerVisualize):-1);
    // Pass uniforms
    if (this.uniforms.u_lut_size) gl.uniform1f(this.uniforms.u_lut_size, this.currentLutSize);
    if (this.uniforms.u_resolution) {
      gl.uniform2f(this.uniforms.u_resolution, this.canvas.width, this.canvas.height);
    }
    const tile = options.tile;
    gl.uniform1i(this.uniforms.u_tile_mode, tile ? 1 : 0);
    if (tile) {
      gl.uniform2f(this.uniforms.u_tile_origin, tile.x, tile.y);
      gl.uniform2f(this.uniforms.u_tile_size, tile.width, tile.height);
      gl.uniform2f(this.uniforms.u_frame_size, tile.frameWidth, tile.frameHeight);
    }

    const adj = options.adjustments;
    if (this.uniforms.u_exposure) gl.uniform1f(this.uniforms.u_exposure, adj.exposure);
    if (this.uniforms.u_temperature) gl.uniform1f(this.uniforms.u_temperature, adj.temperature / 100.0);
    if (this.uniforms.u_tint) gl.uniform1f(this.uniforms.u_tint, adj.tint / 100.0);
    if (this.uniforms.u_highlights) gl.uniform1f(this.uniforms.u_highlights, adj.highlights / 100.0);
    if (this.uniforms.u_shadows) gl.uniform1f(this.uniforms.u_shadows, adj.shadows / 100.0);
    if (this.uniforms.u_contrast) gl.uniform1f(this.uniforms.u_contrast, adj.contrast / 100.0);
    if (this.uniforms.u_saturation) gl.uniform1f(this.uniforms.u_saturation, adj.saturation / 100.0);
    if (this.uniforms.u_grain) gl.uniform1f(this.uniforms.u_grain, adj.grain / 100.0);
    if (this.uniforms.u_sharpness) gl.uniform1f(this.uniforms.u_sharpness, adj.sharpness / 100.0);
    if (this.uniforms.u_vignette) gl.uniform1f(this.uniforms.u_vignette, adj.vignette / 100.0);
    if (this.uniforms.u_film_strength) gl.uniform1f(this.uniforms.u_film_strength, adj.filmStrength / 100.0);

    const compareModeInt = options.compareMode === 'original' ? 1 : options.compareMode === 'split' ? 2 : 0;
    if (this.uniforms.u_compare_mode) gl.uniform1i(this.uniforms.u_compare_mode, compareModeInt);
    if (this.uniforms.u_split_pos) gl.uniform1f(this.uniforms.u_split_pos, options.splitPos);
    if (this.uniforms.u_seed) gl.uniform1f(this.uniforms.u_seed, options.seed ?? 42.0);

    const pd = normalizeProDevelop(options.proDevelop);
    if (this.uniforms.u_pd_vibrance) gl.uniform1f(this.uniforms.u_pd_vibrance, pd.presence.vibrance / 100);
    if (this.uniforms.u_pd_texture) gl.uniform1f(this.uniforms.u_pd_texture, pd.presence.texture / 100);
    if (this.uniforms.u_pd_clarity) gl.uniform1f(this.uniforms.u_pd_clarity, pd.presence.clarity / 100);
    if (this.uniforms.u_pd_dehaze) gl.uniform1f(this.uniforms.u_pd_dehaze, pd.presence.dehaze / 100);
    if (this.uniforms.u_pd_denoise) {
      gl.uniform3f(
        this.uniforms.u_pd_denoise,
        pd.denoise.luminance / 100,
        pd.denoise.color / 100,
        pd.denoise.defringe / 100,
      );
    }
    if (this.uniforms.u_pd_grading_enabled) {
      gl.uniform1i(this.uniforms.u_pd_grading_enabled, isNeutralColorGrading(pd.colorGrading) ? 0 : 1);
    }
    if (this.uniforms.u_pd_grade_shadows) {
      gl.uniform3f(
        this.uniforms.u_pd_grade_shadows,
        pd.colorGrading.shadows.hue,
        pd.colorGrading.shadows.saturation / 100,
        pd.colorGrading.shadows.luminance / 100,
      );
    }
    if (this.uniforms.u_pd_grade_midtones) {
      gl.uniform3f(
        this.uniforms.u_pd_grade_midtones,
        pd.colorGrading.midtones.hue,
        pd.colorGrading.midtones.saturation / 100,
        pd.colorGrading.midtones.luminance / 100,
      );
    }
    if (this.uniforms.u_pd_grade_highlights) {
      gl.uniform3f(
        this.uniforms.u_pd_grade_highlights,
        pd.colorGrading.highlights.hue,
        pd.colorGrading.highlights.saturation / 100,
        pd.colorGrading.highlights.luminance / 100,
      );
    }
    if (this.uniforms.u_pd_grade_blending) {
      gl.uniform1f(this.uniforms.u_pd_grade_blending, pd.colorGrading.blending / 100);
    }
    if (this.uniforms.u_pd_grade_balance) {
      gl.uniform1f(this.uniforms.u_pd_grade_balance, pd.colorGrading.balance / 100);
    }
    if (this.uniforms.u_pd_vignette) {
      gl.uniform4f(
        this.uniforms.u_pd_vignette,
        pd.postCropVignette.amount / 100,
        pd.postCropVignette.midpoint / 100,
        pd.postCropVignette.roundness / 100,
        pd.postCropVignette.feather / 100,
      );
    }
    if (this.uniforms.u_clipping) {
      gl.uniform2f(
        this.uniforms.u_clipping,
        options.clipping?.shadows ? 1 : 0,
        options.clipping?.highlights ? 1 : 0,
      );
    }

    const sharpening=normalizeSharpening(options.sharpening,adj.sharpness);
    if(this.uniforms.u_sharpness)gl.uniform1f(this.uniforms.u_sharpness,sharpening.mode==='legacy'?sharpening.amount/100:0);
    const detail=(options.sharpeningMask||sharpening.mode==='advanced'&&sharpening.amount>0)&&!options.mixerReference&&!options.mixerVisualize&&options.compareMode!=='original'&&!this.detailDisabled;
    gl.uniform1i(this.uniforms.u_detail_fast,options.sharpeningDraft?1:0);
    gl.uniform1i(this.uniforms.u_detail_stage,0);
    gl.uniform1i(this.uniforms.u_detail_mask,options.sharpeningMask?1:0);
    gl.uniform4f(this.uniforms.u_detail,sharpening.amount/100,sharpening.radius,sharpening.detail/100,sharpening.masking/100);
    gl.uniform2f(this.uniforms.u_source_size,options.sourceWidth||this.imageWidth,options.sourceHeight||this.imageHeight);
    // Must precede the detail pre-pass, which applies the local stage inside grade.
    this.applyLocalStage(gl, options.localStage ?? null);
    if(detail){
      try {
        this.ensureDetailTarget();
        this.applyLocalStage(gl, options.localStage ?? null);
        gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,null);gl.uniform1i(this.uniforms.u_graded,4);
        gl.bindFramebuffer(gl.FRAMEBUFFER,this.detailTarget!.handle);
        gl.uniform1i(this.uniforms.u_detail_stage,1);
        gl.bindVertexArray(this.vao);gl.drawArrays(gl.TRIANGLES,0,6);
        gl.bindFramebuffer(gl.FRAMEBUFFER,null);
        gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,this.detailTarget!.colorTexture);gl.uniform1i(this.uniforms.u_graded,4);
        gl.uniform1i(this.uniforms.u_detail_stage,2);
      } catch (error) {
        // A device without the float render target (several mobile GPUs) still
        // has to show the photo: skip advanced detail for this session.
        console.warn('Detail pre-pass unavailable on this device:', error);
        this.detailDisabled = true;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.uniform1i(this.uniforms.u_detail_stage, 0);
        gl.uniform1i(this.uniforms.u_graded, 4);
        gl.activeTexture(gl.TEXTURE4);gl.bindTexture(gl.TEXTURE_2D,null);
      }
    }else if(this.detailTarget&&!options.mixerReference&&!options.mixerVisualize&&sharpening.amount===0&&!options.sharpeningMask){this.detailTarget.dispose();this.detailTarget=null;}
    let activeLens = options.compareMode !== 'original' && !options.sharpeningMask &&
      !options.mixerReference && !options.mixerVisualize &&
      options.lensStage && options.lensStage.tapCount >= 2 ? options.lensStage : null;
    this.sceneMipLevels = 0;
    this.plateMipLevels = 0;
    this.lensPrefilterLevels = 0;
    this.lensPlateSource = null;
    this.mipPaths = { scene: 'off', plate: 'off' };
    if (activeLens) {
      try {
        this.lensSourceTarget ??= new RenderTarget(gl, true);
        const { width, height } = this.canvas;
        // Subject gathers exclusively from the plate. Depth can still need its
        // scene for foreground taps even when a background plate is present.
        const onlyPlate = !!activeLens.alphaMode && !!activeLens.alpha &&
          activeLens.plateMode !== false && activeLens.alphaComposite !== false;
        const levels = onlyPlate ? 0 : this.requestedMips(activeLens, width, height);
        this.sceneMipLevels = this.prepareLensTarget(this.lensSourceTarget, width, height, levels, 'scene');
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.lensSourceTarget.handle);
      } catch (error) {
        console.warn('Lens blur intermediate target unavailable:', error);
        this.noteLensFailure('Lens blur needs RGBA16F GPU rendering; showing the unblurred preview.');
        this.releaseLensResources(gl);
        activeLens = null;
      }
    } else {
      this.releaseLensResources(gl);
    }
    if (!activeLens) gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const stampEnabled = stamp.enabled && !!stamp.date;
    gl.uniform1i(this.uniforms.u_stamp_enabled, !activeLens && stampEnabled ? 1 : 0);
    gl.uniform1i(this.uniforms.u_lens_linear_output, activeLens ? 1 : 0);
    // Any target allocated above may have created a texture on the active unit;
    // bind the mask textures again immediately before the draw that samples them.
    this.applyLocalStage(gl, options.localStage ?? null);
    // Draw
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    if (activeLens) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      try {
        if (activeLens.alphaMode && activeLens.plateMode !== false) this.applyBackgroundPlate(gl, activeLens);
        this.sceneMipLevels = this.buildLensMips(this.lensSourceTarget!, this.canvas.width, this.canvas.height,
          this.sceneMipLevels, 'scene');
        this.applyLensPass(gl, activeLens, stampEnabled, tile);
      } catch (error) {
        // Any lens failure (shader, float texture, OOM): drop the stage and
        // redraw the graded frame so the user keeps their photo (P0 item 8).
        console.warn('Lens blur pass failed; falling back to the graded preview:', error);
        this.noteLensFailure('Lens blur could not run on this device; showing the unblurred preview.');
        this.releaseLensResources(gl);
        this.render({ ...options, lensStage: null });
      }
    }
  }

  private ensureLensProgram(gl: WebGL2RenderingContext): WebGLProgram {
    if (this.lensProgram) return this.lensProgram;
    const compile = (type: number, source: string, label: string): WebGLShader => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error(`Lens blur ${label} shader could not be created`);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        throw new Error(`Lens blur ${label} shader failed to compile: ${log || 'unknown error'}`);
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, LENS_VERTEX_SHADER_SOURCE, 'vertex');
    const fs = compile(gl.FRAGMENT_SHADER, lensFragmentShaderSource(), 'fragment');
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs); gl.deleteShader(fs);
      throw new Error('Lens blur program could not be created');
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`Lens blur program failed to link: ${log || 'unknown error'}`);
    }
    this.lensUniforms = {};
    for (const name of LENS_UNIFORM_NAMES) this.lensUniforms[name] = gl.getUniformLocation(program, name);
    this.lensDepthLinear = !!gl.getExtension('OES_texture_float_linear');
    this.lensProgram = program;
    return program;
  }

  private ensureLensPlateProgram(gl: WebGL2RenderingContext): WebGLProgram {
    if (this.lensPlateProgram) return this.lensPlateProgram;
    const compile = (type: number, source: string, label: string): WebGLShader => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error(`Background plate ${label} shader could not be created`);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        throw new Error(`Background plate ${label} shader failed to compile: ${log || 'unknown error'}`);
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, LENS_VERTEX_SHADER_SOURCE, 'vertex');
    const fs = compile(gl.FRAGMENT_SHADER, plateFragmentShaderSource(), 'fragment');
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs); gl.deleteShader(fs);
      throw new Error('Background plate program could not be created');
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`Background plate program failed to link: ${log || 'unknown error'}`);
    }
    this.lensPlateUniforms = {};
    for (const name of PLATE_UNIFORM_NAMES) this.lensPlateUniforms[name] = gl.getUniformLocation(program, name);
    this.lensPlateProgram = program;
    return program;
  }

  /** Uploads the frame-space matte once per alpha object (R8, rows flipped). */
  private ensureAlphaTexture(gl: WebGL2RenderingContext, plan: LensBlurPlan): WebGLTexture | null {
    const alpha = plan.alpha;
    if (!alpha) return null;
    if (!this.lensAlphaTexture) this.lensAlphaTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.lensAlphaTexture);
    if (this.lensUploadedAlpha !== alpha) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      // Top-down rows are flipped once, matching the depth texture and the
      // gather's scene space where v = 1 is the image top. Scratch buffer is
      // reused so a re-segmentation does not allocate a frame-sized array.
      const flipped = this.scratchBytes(alpha.data.length);
      const { width, height } = alpha;
      for (let row = 0; row < height; row++) {
        flipped.set(alpha.data.subarray(row * width, (row + 1) * width), (height - 1 - row) * width);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, flipped);
      this.lensUploadedAlpha = alpha;
    }
    return this.lensAlphaTexture;
  }

  /**
   * WO-HF-01.3 FG/BG separation. One seed pass averages only pixels the matte
   * calls background, then propagate passes fill the subject area from its
   * surroundings. The result is a scene-sized background plate whose subject
   * region carries no foreground colour, so the PSF gather can never pull
   * subject colour into the bokeh.
   */
  private applyBackgroundPlate(gl: WebGL2RenderingContext, plan: LensBlurPlan): void {
    const scene = this.lensSourceTarget?.colorTexture;
    if (!scene || !plan.alpha) return;
    const alphaTexture = this.ensureAlphaTexture(gl, plan);
    if (!alphaTexture) return;
    const program = this.ensureLensPlateProgram(gl);
    const u = this.lensPlateUniforms;
    const width = Math.max(1, Math.round(this.canvas.width * PLATE_SCALE));
    const height = Math.max(1, Math.round(this.canvas.height * PLATE_SCALE));
    const alphaRect = plan.alphaRect ?? [0, 0, 1, 1];
    const sourceShortSide = Math.min(this.canvas.width, this.canvas.height);
    const baseRadius = Math.max(1, plateRadiusPx(plan.maxCocShortSide * sourceShortSide)) * PLATE_SCALE;
    const key = `${width}x${height}:${plan.alphaRect?.join(',') ?? ''}:${baseRadius.toFixed(2)}`;
    const passes = PLATE_REFINE_PASSES + 2;

    const targets: [RenderTarget, RenderTarget] = [
      this.lensPlateTargets[0] ?? (this.lensPlateTargets[0] = new RenderTarget(gl, true)),
      this.lensPlateTargets[1] ?? (this.lensPlateTargets[1] = new RenderTarget(gl, true)),
    ];
    const levels = this.requestedMips(plan, width, height);
    const finalTarget = targets[(passes - 1) % 2];
    targets[1 - (passes - 1) % 2].ensure(width, height);
    const allocatedLevels = this.prepareLensTarget(finalTarget, width, height, levels, 'plate');

    gl.useProgram(program);
    gl.viewport(0, 0, width, height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene);
    gl.uniform1i(u.u_q02_plate_scene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, alphaTexture);
    gl.uniform1i(u.u_q02_plate_alpha, 1);
    gl.uniform4f(u.u_q02_plate_alpha_rect, alphaRect[0], alphaRect[1], alphaRect[2], alphaRect[3]);
    gl.uniform2f(u.u_q02_plate_texel, 1 / width, 1 / height);
    gl.uniform1i(u.u_q02_plate_prev, 2);

    for (let pass = 0; pass < passes; pass++) {
      const target = targets[pass % 2];
      const previous = targets[(pass + 1) % 2];
      // Leave the target's own texture unbound before it becomes the draw buffer.
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.handle);
      gl.bindTexture(gl.TEXTURE_2D, previous.colorTexture);
      gl.uniform1i(u.u_q02_plate_seed, pass < 2 ? 2 - pass : 0);
      gl.uniform1f(u.u_q02_plate_radius, baseRadius * Math.max(1, pass - 1));
      gl.bindVertexArray(this.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.bindVertexArray(null);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    this.lensPlateKey = key;
    this.lensPlateSource = finalTarget.colorTexture;
    this.plateMipLevels = this.buildLensMips(finalTarget, width, height, allocatedLevels, 'plate');
  }

  private requestedMips(plan: LensBlurPlan, width: number, height: number): number {
    return Math.ceil(planPrefilterLevel({ width, height }, plan.maxCocShortSide, this.effectiveTaps(plan)));
  }

  private effectiveTaps(plan: LensBlurPlan): number {
    return Math.min(plan.tapCount, plan.quality === 'preview' ? 32 : 64);
  }

  private prepareLensTarget(
    target: RenderTarget, width: number, height: number, levels: number, source: 'scene' | 'plate',
  ): number {
    try {
      target.ensure(width, height, levels);
      target.invalidateMips();
      return levels;
    } catch (error) {
      if (levels === 0) throw error;
      target.ensure(width, height);
      this.mipPaths[source] = 'level-0';
      console.warn(`Lens ${source} mip allocation failed, using linear level 0:`, error);
      return 0;
    }
  }

  private buildLensMips(
    target: RenderTarget, width: number, height: number, levels: number, source: 'scene' | 'plate',
  ): number {
    if (levels === 0) return 0;
    // Native reduction of odd extents is implementation-dependent. On Metal
    // it aliased alternating black/white columns instead of averaging them.
    // Use the area box whenever a reduction has unequal source footprints.
    const divisor = 2 ** levels;
    if (width % divisor === 0 && height % divisor === 0 && target.generateMips()) {
      target.setMipFilter(true);
      this.mipPaths[source] = 'native';
      return levels;
    }
    try {
      this.mipDownsample ??= new LinearMipDownsample(this.gl!);
      this.mipDownsample.build(target.colorTexture!, width, height, levels);
      this.mipPaths[source] = 'custom';
      return levels;
    } catch (error) {
      target.invalidateMips();
      this.mipPaths[source] = 'level-0';
      console.warn(`Lens ${source} mip levels unavailable, using linear level 0:`, error);
      return 0;
    }
  }

  private bindLensBoundary(gl: WebGL2RenderingContext, plan: LensBlurPlan, fallback: WebGLTexture): boolean {
    const u = this.lensUniforms;
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, fallback);
    gl.uniform1i(u.u_q02_lens_boundary, 5);
    gl.uniform1f(u.u_q02_lens_boundary_scale, 0);
    if (!this.sceneMipLevels || !(plan.alpha || plan.depth &&
        (plan.depthMode === 'depth' || plan.guardStrength > 0))) return false;

    const [left, bottom, right, top] = plan.alphaRect ?? [0, 0, 1, 1];
    const maxSize = this.getMaxTextureSize();
    const width = Math.min(maxSize, Math.max(plan.width, Math.ceil((plan.alpha?.width ?? 0) * (right - left))));
    const height = Math.min(maxSize, Math.max(plan.height, Math.ceil((plan.alpha?.height ?? 0) * (top - bottom))));
    const key = `${width}x${height}:${plan.alphaRect?.join(',') ?? ''}`;
    if (this.boundaryPlan !== plan || this.boundaryKey !== key) {
      const distance = prefilterBoundaryDistance(plan, width, height);
      this.boundaryPlan = plan;
      this.boundaryKey = key;
      this.boundaryHasEdges = distance !== null;
      if (!distance) return false;
      if (!this.boundaryTexture) this.boundaryTexture = gl.createTexture();
      if (!this.boundaryTexture) throw new Error('Boundary texture could not be allocated');
      gl.bindTexture(gl.TEXTURE_2D, this.boundaryTexture);
      const flipped = this.scratchBytes(distance.length);
      for (let y = 0; y < height; y++) {
        flipped.set(distance.subarray(y * width, (y + 1) * width), (height - 1 - y) * width);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, flipped);
    }
    if (!this.boundaryHasEdges) return false;
    gl.bindTexture(gl.TEXTURE_2D, this.boundaryTexture);
    gl.uniform1f(u.u_q02_lens_boundary_scale, Math.min(this.canvas.width / width, this.canvas.height / height));
    // A subsampled guide can miss thin or fractional matte coverage.
    return !!plan.alpha && width >= plan.alpha.width && height >= plan.alpha.height;
  }

  /**
   * Releases every GPU resource the lens/plate path owns and forgets the upload
   * cache, so the next activation re-uploads cleanly. Called when the stage goes
   * inert and after a failed pass; on iOS each of these textures is a real slice
   * of the tab's memory cap.
   */
  private releaseLensResources(gl: WebGL2RenderingContext): void {
    if (this.lensSourceTarget) { this.lensSourceTarget.dispose(); this.lensSourceTarget = null; }
    for (const target of this.lensPlateTargets) target?.dispose();
    this.lensPlateTargets = [null, null];
    this.mipDownsample?.dispose();
    this.mipDownsample = null;
    if (this.boundaryTexture) gl.deleteTexture(this.boundaryTexture);
    this.boundaryTexture = null;
    this.boundaryPlan = null;
    this.boundaryKey = '';

    if (this.lensPsfTexture) { gl.deleteTexture(this.lensPsfTexture); this.lensPsfTexture = null; }
    if (this.lensDepthTexture) { gl.deleteTexture(this.lensDepthTexture); this.lensDepthTexture = null; }
    if (this.lensAlphaTexture) { gl.deleteTexture(this.lensAlphaTexture); this.lensAlphaTexture = null; }
    this.lensUploadedPlan = null;
    this.lensUploadedAlpha = null;
    this.lensDepthSource = null;
    this.lensDepthKey = '';
    this.lensDepthPlan = null;
    this.lensPlateSource = null;
    this.lensPlateKey = '';
    this.flipFloatScratch = null;
    this.flipByteScratch = null;
  }

  /** Grows a reused Float32 row-flip scratch buffer to at least `length`. */
  private scratchFloat(length: number): Float32Array {
    if (!this.flipFloatScratch || this.flipFloatScratch.length !== length) {
      this.flipFloatScratch = new Float32Array(length);
    }
    return this.flipFloatScratch;
  }

  /** Grows a reused Uint8 row-flip scratch buffer to at least `length`. */
  private scratchBytes(length: number): Uint8Array {
    if (!this.flipByteScratch || this.flipByteScratch.length !== length) {
      this.flipByteScratch = new Uint8Array(length);
    }
    return this.flipByteScratch;
  }

  /**
   * Plans are uploaded once per object; repeat frames rebind the same textures.
   */
  private applyLensPass(
    gl: WebGL2RenderingContext,
    plan: LensBlurPlan,
    stampEnabled = false,
    tile?: RenderRequest['tile'],
  ) {
    const scene = this.lensSourceTarget?.colorTexture;
    if (!scene) return;
    const program = this.ensureLensProgram(gl);
    const u = this.lensUniforms;
    gl.useProgram(program);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);

    this.lensPrefilterLevels = Math.max(this.sceneMipLevels, this.plateMipLevels);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene);
    gl.uniform1i(u.u_q02_lens_scene, 0);
    const { width, height } = this.canvas;
    const cellScale = Math.sqrt(Math.PI / this.effectiveTaps(plan)) * PSF_PREFILTER_FOOTPRINT;
    gl.uniform3f(u.u_q02_lens_prefilter, cellScale, this.sceneMipLevels, Math.min(width, height));
    gl.uniform3f(u.u_q02_lens_plate_prefilter, cellScale, this.plateMipLevels,
      Math.min(Math.round(width * PLATE_SCALE), Math.round(height * PLATE_SCALE)));

    if (!this.lensPsfTexture) {
      this.lensPsfTexture = gl.createTexture();
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lensPsfTexture);
    if (this.lensUploadedPlan !== plan) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // The chunk gathers in scene space where +v points image-up, but the CPU
      // reference applies tap dy top-down; mirror dy once per plan.
      const psf = new Float32Array(plan.psf.length);
      psf.set(plan.psf);
      for (let i = 1; i < psf.length; i += 4) psf[i] = -plan.psf[i];
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 64, 1, 0, gl.RGBA, gl.FLOAT, psf);
    }
    gl.uniform1i(u.u_q02_lens_psf, 1);

    gl.activeTexture(gl.TEXTURE2);
    if (plan.depth) {
      if (!this.lensDepthTexture) this.lensDepthTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.lensDepthTexture);
      // The depth field is a function of (matte buffer, frame size) only. A
      // slider drag changes aperture/blur but not the depth, so keying the
      // upload on the source identity keeps a canvas-sized R32F upload (and its
      // flipped scratch copy) off every pointer event — the reuse the P0 brief
      // asks for.
      // FIX-01 — mode is part of the identity. Depth mode and Subject mode both
      // carry the same matte, so keying on the matte alone kept the previous
      // mode's texture and the picture did not match the selected mode.
      const depthKey = lensDepthUploadKey(plan);
      const depthSource = plan.alpha?.data ?? plan.depth;
      if (
        shouldUploadLensDepth(
          { key: this.lensDepthKey, plan: this.lensDepthPlan, alpha: (this.lensDepthSource as Uint8Array | null) ?? null },
          plan,
        )
      ) {
        const filter = this.lensDepthLinear ? gl.LINEAR : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        // plan.depth is top-down row-major, while the wrapper samples the
        // scene target's v=1 at image top. UNPACK_FLIP_Y_WEBGL is ignored for
        // ArrayBufferView uploads (and other paths need it false), so flip the
        // rows into a reused scratch array before upload.
        const { width, height, relativeDepth } = plan;
        const guardDepth = relativeDepth ?? plan.depth;
        const flipped = this.scratchFloat(width * height * (relativeDepth ? 2 : 1));
        for (let row = 0; row < height; row++) {
          const source = row * width;
          const destination = (height - 1 - row) * width;
          if (relativeDepth) {
            for (let x = 0; x < width; x++) {
              flipped[2 * (destination + x)] = plan.depth[source + x];
              flipped[2 * (destination + x) + 1] = relativeDepth[source + x];
            }
          } else {
            flipped.set(plan.depth.subarray(source, source + width), destination);
          }
        }
        // The cancellation guard is always one on a finite constant field.
        const first = guardDepth[0];
        this.lensDepthUniform = plan.guardStrength > 0 && Number.isFinite(first) &&
          guardDepth.every(value => value === first);
        gl.texImage2D(gl.TEXTURE_2D, 0, relativeDepth ? gl.RG32F : gl.R32F,
          width, height, 0, relativeDepth ? gl.RG : gl.RED, gl.FLOAT, flipped);
        this.lensDepthSource = depthSource;
        this.lensDepthKey = depthKey;
        this.lensDepthPlan = plan;
      }
      gl.uniform1i(u.u_q02_lens_use_depth, 1);
    } else {
      if (!this.lensFallbackDepth) {
        this.lensFallbackDepth = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.lensFallbackDepth);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1, 1, 0, gl.RED, gl.FLOAT, new Float32Array([0]));
      } else {
        gl.bindTexture(gl.TEXTURE_2D, this.lensFallbackDepth);
      }
      gl.uniform1i(u.u_q02_lens_use_depth, 0);
    }
    gl.uniform1i(u.u_q02_lens_depth, 2);

    gl.uniform1i(u.u_q02_lens_taps, this.effectiveTaps(plan));
    gl.uniform1f(u.u_q02_lens_aspect, width / height);
    gl.uniform1f(u.u_q02_lens_focus_plane, plan.focusPlane);
    gl.uniform1f(u.u_q02_lens_focus_range, plan.focusRange);
    gl.uniform1f(u.u_q02_lens_falloff, plan.falloff);
    gl.uniform1f(u.u_q02_lens_max_coc, plan.maxCocShortSide);
    const [left, bottom, right, top] = plan.alphaRect ?? [0, 0, 1, 1];
    // The guide map samples inside a crop only. On tile edges the matte
    // texture can interpolate with texels outside that crop.
    const fullMatte = left === 0 && bottom === 0 && right === 1 && top === 1;
    gl.uniform1f(u.u_q02_lens_highlight_boost, plan.highlightBoost);
    // WO-HF-02 · WO-03: alpha tap rejection at the subject boundary (hybrid
    // depth mode only; the subject path keeps 0 so its output is unchanged).
    if (u.u_q02_lens_alpha_guard) gl.uniform1f(u.u_q02_lens_alpha_guard, plan.alphaGuard ?? 0);

    // WO-HF-01.3: alpha mode gathers the background plate and composites by
    // the matte; the frame rect maps this crop's uv into the frame-space matte.
    // The upload helper binds whatever unit is active, so select the alpha unit
    // first — otherwise it would overwrite the depth texture on unit 2.
    gl.activeTexture(gl.TEXTURE4);
    const alphaTexture = plan.alphaMode ? this.ensureAlphaTexture(gl, plan) : null;
    gl.bindTexture(gl.TEXTURE_2D, alphaTexture ?? scene);
    gl.uniform1i(u.u_q02_lens_alpha, 4);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.lensPlateSource ?? scene);
    gl.uniform1i(u.u_q02_lens_plate, 3);
    gl.uniform4f(u.u_q02_lens_alpha_rect, left, bottom, right, top);
    gl.uniform1i(u.u_q02_lens_alpha_mode, alphaTexture ? 1 : 0);
    gl.uniform1i(u.u_q02_lens_alpha_composite, plan.alphaComposite === false ? 0 : 1);
    gl.uniform1i(u.u_q02_lens_plate_mode, this.lensPlateSource ? 1 : 0);
    const coversMatte = this.bindLensBoundary(gl, plan, scene);
    gl.uniform1i(u.u_q02_lens_guard_relative_depth, plan.relativeDepth ? 1 : 0);
    gl.uniform4f(u.u_q02_lens_guard, plan.guardBand,
      plan.depth && !this.lensDepthUniform ? plan.guardStrength : 0, 0, fullMatte && coversMatte ? 1 : 0);
    gl.uniform1i(u.u_q02_lens_mode, plan.depthMode === 'depth' ? 2 : plan.alphaMode ? 1 : 0);

    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, this.stampTexture ?? scene);
    gl.uniform1i(u.u_stamp, 6);
    gl.uniform1i(u.u_stamp_enabled, stampEnabled ? 1 : 0);
    gl.uniform4fv(u.u_stamp_rect, this.stampRect);
    if (tile) {
      gl.uniform2f(u.u_frame_size, tile.frameWidth, tile.frameHeight);
      gl.uniform2f(u.u_tile_origin, tile.x, tile.y);
      gl.uniform2f(u.u_tile_size, tile.width, tile.height);
      gl.uniform1i(u.u_tile_enabled, 1);
    } else {
      gl.uniform2f(u.u_frame_size, width, height);
      gl.uniform2f(u.u_tile_origin, 0, 0);
      gl.uniform2f(u.u_tile_size, width, height);
      gl.uniform1i(u.u_tile_enabled, 0);
    }

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    this.lensUploadedPlan = plan;
  }

  /**
   * Binds Q02 mask canvases from texture unit 5 upward and uploads the group
   * uniforms. Without an active plan the CP2 path stays untouched: the group
   * count is only reset when it was raised before, so inert frames issue no
   * local-stage GL calls at all.
   */
  private applyLocalStage(gl: WebGL2RenderingContext, plan: LocalStagePlan | null) {
    const countLocation = this.uniforms.u_q02_local_group_count;
    if (!countLocation) return;
    if (!plan || plan.groups.length === 0) {
      if (this.localGroupCount !== 0) {
        gl.uniform1i(countLocation, 0);
        this.localGroupCount = 0;
      }
      // FIX-04 — the last mask is gone (or the photo changed): hand the mask
      // textures back instead of keeping them for a stage that is not there.
      if (this.localMaskTextures.length > 0) this.releaseMaskTextures(gl);
      return;
    }
    const budget = localStageTextureBudget(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number);
    const count = Math.min(plan.groups.length, budget.groupLimit);
    if (count === 0) {
      if (!this.warnedLocalBudget) {
        this.warnedLocalBudget = true;
        console.warn('Local stage skipped: this device has no texture units above the base pipeline.');
      }
      if (this.localGroupCount !== 0) {
        gl.uniform1i(countLocation, 0);
        this.localGroupCount = 0;
      }
      return;
    }

    // Bind on every call, upload only when a mask's identity changed. A render
    // target allocated later in the same frame (the detail prepass, the lens
    // scene target) creates its texture on whichever unit is active and binds
    // null there afterwards, so a mask texture bound once earlier in the frame
    // can be replaced by an empty one before the pixel it feeds is drawn — which
    // is how a local adjustment silently vanished whenever Lens Blur was enabled
    // (WO-HF-04 UAT-E). Re-binding the cached textures costs nothing.
    //
    // FIX-03: identity comes from the plan's mask keys, not from the plan
    // object. An adjustment-only edit builds a new plan with the same coverage
    // buffers, so this loop binds and updates uniforms without a single
    // `texImage2D`.
    const uploads: number[] = [];
    for (let index = 0; index < count; index++) {
      const currentKey = plan.maskKeys ? plan.maskKeys[index] : undefined;
      const previousCanvas = this.localPlanMasks[index];
      const changed =
        plan.maskKeys !== undefined
          ? this.localMaskKeys[index] !== currentKey
          : previousCanvas !== plan.masks[index];
      if (changed) uploads.push(index);
    }
    for (let index = 0; index < count; index++) {
      let texture = this.localMaskTextures[index];
      if (!texture) {
        texture = gl.createTexture();
        if (!texture) continue;
        this.localMaskTextures[index] = texture;
      }
      gl.activeTexture(gl.TEXTURE0 + budget.base + index);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (uploads.includes(index)) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        // FIX-04: the mask canvas is the grid buffer itself; the sampler's
        // bilinear filter is what scales it to the frame.
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, plan.masks[index]);
        recordTextureUpload();
      }
    }
    if (uploads.length > 0) {
      this.localPlanMasks = plan.masks.slice();
      this.localMaskKeys = plan.maskKeys ? plan.maskKeys.slice() : plan.masks.map((_, index) => `canvas-${index}`);
    }
    // Surplus textures from a previous, larger plan are released here rather
    // than left bound to dead canvases (FIX-04 resource rule).
    let released = 0;
    for (let index = count; index < this.localMaskTextures.length; index++) {
      const texture = this.localMaskTextures[index];
      if (texture) {
        gl.deleteTexture(texture);
        released += 1;
      }
    }
    recordTextureReleases(released);
    if (this.localMaskTextures.length > count) {
      this.localMaskTextures.length = count;
      this.localMaskKeys.length = Math.min(this.localMaskKeys.length, count);
      this.localPlanMasks.length = Math.min(this.localPlanMasks.length, count);
    }

    const units = new Int32Array(8);
    for (let index = 0; index < 8; index++) units[index] = budget.base + Math.min(index, count - 1);
    gl.uniform1iv(this.uniforms['u_q02_local_masks[0]'], units);

    const opacity = new Float32Array(8);
    const blend = new Int32Array(8);
    const adjustA = new Float32Array(32);
    const adjustB = new Float32Array(32);
    const adjustC = new Float32Array(32);
    for (let index = 0; index < count; index++) {
      const group = plan.groups[index];
      opacity[index] = group.opacity;
      blend[index] = localStageBlendCode(group.blend);
      const values = localStageAdjustmentUniforms(group.adjustment);
      adjustA.set(values.a, index * 4);
      adjustB.set(values.b, index * 4);
      adjustC.set(values.c, index * 4);
    }
    gl.uniform1i(countLocation, count);
    this.localGroupCount = count;
    gl.uniform1fv(this.uniforms['u_q02_local_group_opacity[0]'], opacity);
    gl.uniform1iv(this.uniforms['u_q02_local_group_blend[0]'], blend);
    gl.uniform4fv(this.uniforms['u_q02_local_adjust_a[0]'], adjustA);
    gl.uniform4fv(this.uniforms['u_q02_local_adjust_b[0]'], adjustB);
    gl.uniform4fv(this.uniforms['u_q02_local_adjust_c[0]'], adjustC);
    // Leave the sampler unit state where the rest of the frame expects it.
    gl.activeTexture(gl.TEXTURE0);
  }

  private ensureDetailTarget(){
    const gl=this.gl!;
    this.detailTarget??=new RenderTarget(gl);
    gl.activeTexture(gl.TEXTURE4);
    this.detailTarget.ensure(this.canvas.width,this.canvas.height);
  }
  /**
   * Reads raw pixel data from canvas framebuffer for testing and verification.
   */
  public readPixels(x: number, y: number, w: number, h: number): Uint8Array | null {
    const gl = this.gl;
    if (!gl || this.isContextLost) return null;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels;
  }

  /**
   * WO-HF-04.1 · FIX-04 — releases every mask texture and upload identity.
   * Called when the photo changes (the grid belongs to the old photo) and when
   * the renderer is rebuilt, so a session never leaves mask textures bound.
   */
  public releaseLocalStageResources(): void {
    const gl = this.gl;
    if (gl) this.releaseMaskTextures(gl);
    this.localGroupCount = 0;
  }

  /** Deletes every bound mask texture and forgets its identity (FIX-04). */
  private releaseMaskTextures(gl: WebGL2RenderingContext): void {
    let released = 0;
    for (const texture of this.localMaskTextures) {
      if (texture) {
        gl.deleteTexture(texture);
        released += 1;
      }
    }
    recordTextureReleases(released);
    this.localMaskTextures = [];
    this.localMaskKeys = [];
    this.localPlanMasks = [];
  }

  public destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.contextListeners.abort();
    this.onContextRestoredCallback = undefined;
    const gl = this.gl;
    if (!gl) return;
    if(this.detailTarget){this.detailTarget.dispose();this.detailTarget=null;}
    if (this.imageTexture) {
      gl.deleteTexture(this.imageTexture);
      this.imageTexture = null;
    }
    if (this.lutTexture) {
      gl.deleteTexture(this.lutTexture);
      this.lutTexture = null;
    }
    if (this.stampTexture) { gl.deleteTexture(this.stampTexture); this.stampTexture = null; }
    if (this.curveTexture) { gl.deleteTexture(this.curveTexture); this.curveTexture = null; }
    for (const texture of this.localMaskTextures) { if (texture) gl.deleteTexture(texture); }
    this.localMaskTextures = []; this.localMaskKeys = []; this.localPlanMasks = []; this.localGroupCount = 0;
    this.releaseLensResources(gl);
    gl.deleteTexture(this.lensFallbackDepth);
    this.lensFallbackDepth = null;
    gl.deleteProgram(this.lensProgram);
    this.lensProgram = null;
    gl.deleteProgram(this.lensPlateProgram);
    this.lensPlateProgram = null;
    this.lensPlateUniforms = {};
    this.lensUniforms = {}; this.lensUploadedPlan = null;
    this.lensDepthSource = null; this.lensDepthKey = ''; this.lensDepthPlan = null; this.lensPlateKey = '';
    this.flipFloatScratch = null; this.flipByteScratch = null;
    if (this.quadBuffer) { gl.deleteBuffer(this.quadBuffer); this.quadBuffer = null; }
    if (this.vao) { gl.deleteVertexArray(this.vao); this.vao = null; }
    if (this.program) {
      gl.deleteProgram(this.program);
      this.program = null;
    }
    // Export canvases are single-use and detached; without an explicit loss
    // Chromium keeps the context alive and repeated export/cancel cycles
    // exhaust the page's budget. Attached canvases (viewport, loupe) may be
    // reused by a new renderer, so their context must stay restorable.
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose && !this.canvas.isConnected) lose.loseContext();
    this.isInitialized = false;
    this.gl = null;
  }
}
