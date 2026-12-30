import {sharpeningPreviewSize} from '../types/sharpening';
import {DetailLoupe} from './Sharpening';
import { ColorMixerPanel } from './ColorMixer';
import { ColorMixerSettings, HSL, MIXER_COLORS, normalizeColorMixer } from '../types/colorMixer';
import { mixerBandWeights, rgbToHsl, pointFromColor } from '../engine/color/colorMixer';
import { CameraEffects } from './CameraEffects';
import { ToneCurveOverlay, Histogram } from './ToneCurve';
import { histogramFromPixels } from '../engine/color/userCurves';
import { getMargarinePreset } from '../presets/margarine';
import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { useEditorStore, startMaskBridge } from '../stores/editorStore';
import { WebGL2FilmRenderer } from '../engine/renderer/webglRenderer';
import { createWebGLPipelineBackend, type WebGLPipelineBackend } from '../engine/renderer/webglPipelineBackend';
import { runRenderPipelineSync } from '../engine/pipeline/renderPipeline';
import {
  createPreviewRenderScheduler,
  type PreviewRenderScheduler,
} from '../engine/pipeline/previewRenderScheduler';
import type { PreviewRequestFlags } from '../engine/pipeline/renderPipeline';
import type { RenderSettings } from '../engine/pipeline/renderSettings';
import { useProDevelopStore } from '../stores/proDevelopStore';
import { useUIStore } from '../stores/uiStore';
import { solveWhiteBalanceFromRgb } from '../engine/color/histogram';
import { clampPreviewSize } from '../engine/platform/deviceProfile';
import { composeDevelop, rawDevelopStateFromInfo } from '../engine/contracts/develop';
import { geometryOutputSize } from '../engine/optical/geometry';
import { LensBlurOverlay } from './optical/LensBlurOverlay';
import { LensBlurOverlayPanel } from './optical/LensBlurOverlayPanel';
import { GuidedUprightOverlay } from './geometry/GuidedUprightOverlay';
import { CropOverlay } from './geometry/CropOverlay';
import { isFeatureVisible } from '../config/featureVisibility';
import { useMaskUiStore } from '../stores/maskUiStore';
import { useMaskLayerUiStore, startMaskLayerBridge } from '../stores/maskLayerStore';
import { MaskLayerOverlay } from './masks/MaskLayerOverlay';
import { SpotHealOverlay } from './masks/SpotHealOverlay';
import { createQ02RenderRegistry } from '../engine/optical/modules';
import { planLensStage } from '../engine/optical/lensPlan';
import { useDepthUiStore } from '../stores/depthUiStore';
import type { LensBlurPlan } from '../engine/contracts/lensBlur';
import { lensStageCacheMatches, type LensStageCacheEntry } from './optical/lensStageCache';
import { frameProjection, projectAlphaToFrame, projectDepthToFrame } from '../engine/geometry/frameProjection';
import { compileMaskLayersForPhoto } from '../engine/local/maskLayerRuntime';
import { loadCubeLut, ParsedLut3D } from '../engine/color/lutLoader';
import { FILM_PROFILES } from '../films/registry';
import { isWorkspaceVideo } from '../engine/image/workspace';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { Columns, Eye, ZoomIn, ZoomOut, Maximize2, Sparkles, AlertCircle } from 'lucide-react';
import { ImageDropzone } from './ImageDropzone';

// Clamp pan based on viewport geometry and zoom level
function clampPan(
  pan: { x: number; y: number },
  zoom: number,
  fittedWidth: number,
  fittedHeight: number,
  containerWidth: number,
  containerHeight: number
): { x: number; y: number } {
  if (zoom <= 1.001) {
    return { x: 0, y: 0 };
  }
  const dispW = fittedWidth * zoom;
  const dispH = fittedHeight * zoom;
  const margin = 40; // Allow comfortable inspection of image corners/edges

  // Allow pan to navigate all image edges and anchor details under cursor
  const maxPanX = Math.abs(dispW - containerWidth) / 2 + margin;
  const maxPanY = Math.abs(dispH - containerHeight) / 2 + margin;

  return {
    x: Math.min(maxPanX, Math.max(-maxPanX, pan.x)),
    y: Math.min(maxPanY, Math.max(-maxPanY, pan.y)),
  };
}

export const Viewport: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [videoDragOver, setVideoDragOver] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<WebGL2FilmRenderer | null>(null);
  const pipelineBackendRef = useRef<WebGLPipelineBackend | null>(null);
  const renderRegistryRef = useRef(createQ02RenderRegistry());
  const currentLutRef = useRef<ParsedLut3D | null>(null);

  const {
    image,
    activeFilmId,
    activePresetId,
    adjustments,
    camera,
    sharpening,sharpeningMask,isSharpeningDragging,
    colorMixer,isColorMixerOpen,mixerTool,mixerVisualize,mixerPointId,
    isToneCurveOpen,
    curves,
    geometry,
    optical,
    localAdjustments,
    maskLayers,
    rawDevelop,
    lensBlur,
    isLensBlurDepthEditing,
    compareMode,
    setCompareMode,
    splitPos,
    setSplitPos,
    zoom,
    pan,
    setPan,
    setZoomAndPan,
    resetZoomPan,
  } = useEditorStore();

  const proDevelop = useProDevelopStore((s) => s.settings);
  const clippingShadows = useUIStore((s) => s.clippingShadows);
  const clippingHighlights = useUIStore((s) => s.clippingHighlights);
  const wbDropperActive = useUIStore((s) => s.wbDropperActive);
  const cropOverlayOpen = useUIStore((s) => s.cropOverlayOpen);
  const setCropOverlayOpen = useUIStore((s) => s.setCropOverlayOpen);

  const lensPaintMode = useMaskUiStore((s) => s.lensPaintMode);
  const lensBrushRadius = useMaskUiStore((s) => s.lensBrushRadius);
  // An auto subject matte drives lens blur (WO-HF-01.3: alpha × PSF); without
  // one the blur stays inert unless a legacy recipe carries its own guide.
  const matteAlpha = useMaskUiStore((s) => s.matteAlpha);
  const matteVersion = useMaskUiStore((s) => s.matteVersion);
  // WO-HF-02 · WO-05 follow-up — the depth field is the other input the auto
  // focus plane is derived from. Subscribing to its version is what repaints the
  // canvas the moment `Analyze depth` lands (the plan reads the field straight
  // from the store, so nothing else here changed), and it is the same path that
  // re-plans once `Auto subject` supplies the matte: matte version + depth
  // version both re-render, and the plan cache compares both buffer identities.
  const depthFieldVersion = useDepthUiStore((s) => s.version);

  // The crop editor is gone with the Geometry panel (FEATURE_VISIBILITY.geometry),
  // so the canvas always shows the committed crop.
  const frameGeometry = geometry;

  // WO-HF-03.1 — entering the Upright editor on a phone puts the whole photo
  // back in the frame: a guide line can only be drawn on an edge the user can
  // see, so a zoomed/panned view is reset to fit when the tool opens.
  const maskEditing = useMaskLayerUiStore((s) => s.editing);
  // WO-HF-04.2.1 (FIX-04) — a solved object cut is not a store edit, so the
  // preview has to be told to draw again when the worker answers.
  const objectSolveVersion = useMaskLayerUiStore((s) => s.objectSolveVersion);
  const guidedUprightActive = useEditorStore((s) => s.guidedUpright.active);
  // WO-HF-04: like Guided Upright, mask editing needs the whole photo in the
  // frame — a mask cannot be painted on an edge the user cannot see.
  useEffect(() => {
    if (!maskEditing) return;
    if (typeof window === 'undefined' || !window.matchMedia('(max-width: 767px)').matches) return;
    useEditorStore.getState().resetZoomPan();
  }, [maskEditing]);
  useEffect(() => {
    if (!guidedUprightActive) return;
    if (typeof window === 'undefined' || !window.matchMedia('(max-width: 767px)').matches) return;
    useEditorStore.getState().resetZoomPan();
  }, [guidedUprightActive]);

  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [isPressHolding, setIsPressHolding] = useState(false);
  const [rendererError, setRendererError] = useState<string | null>(null);
  // Non-blocking notice when the lens-blur stage gave up (P0 item 8): the frame
  // falls back to the graded preview and this says why.
  const [lensStageError, setLensStageError] = useState<string | null>(null);

  // Interaction refs
  const panStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;

  // Touch gesture state
  const activeTouchesRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStartRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
    zoom: number;
    pan: { x: number; y: number };
  } | null>(null);
  const lastTapTimeRef = useRef<number>(0);

  // Latest state references for WebGL callbacks
  const imageRef = useRef(image);
  imageRef.current = image;
  const filmIdRef = useRef(activeFilmId);
  filmIdRef.current = activeFilmId;
  const sharpRef=useRef(sharpening);sharpRef.current=sharpening;
  const draftRef=useRef(isSharpeningDragging);draftRef.current=isSharpeningDragging;
  const maskRef=useRef(sharpeningMask);maskRef.current=sharpeningMask;
  const mixerRef=useRef(colorMixer);mixerRef.current=colorMixer;
  const visualizeRef=useRef<string|null>(null);visualizeRef.current=isColorMixerOpen&&mixerVisualize?(mixerPointId||colorMixer.points[0]?.id||null):null;
  const lutFilmRef=useRef('');
  const mixerGesture=useRef<{pointerId:number|null;y:number;basis:ColorMixerSettings;weights:number[];axis:'hue'|'saturation'|'luminance'}|null>(null);
  useLayoutEffect(()=>{
    mixerGesture.current=null;
    return()=>{if(mixerGesture.current?.pointerId!=null){const state=useEditorStore.getState();state.setColorMixer(state.colorMixer);mixerGesture.current=null;}};
  },[mixerTool,image]);
  const isToneCurveOpenRef = useRef(isToneCurveOpen); isToneCurveOpenRef.current = isToneCurveOpen;
  const curvesRef = useRef(curves); curvesRef.current = curves;
  const geometryRef = useRef(frameGeometry); geometryRef.current = frameGeometry;
  const opticalRef = useRef(optical); opticalRef.current = optical;
  const localRef = useRef(localAdjustments); localRef.current = localAdjustments;
  const maskLayersRef = useRef(maskLayers); maskLayersRef.current = maskLayers;
  const lensRef = useRef(lensBlur); lensRef.current = lensBlur;
  const lensCacheRef = useRef<LensStageCacheEntry<typeof lensBlur> | null>(null);
  const histogramCanvas = useRef<HTMLCanvasElement | null>(null);
  const histogramTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [histogram, setHistogram] = useState<number[][] | null>(null);
  useEffect(()=>()=>{if(histogramTimer.current)clearTimeout(histogramTimer.current);schedulerRef.current?.cancel();histogramTimer.current=null;},[]);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const adjustmentsRef = useRef(adjustments);
  adjustmentsRef.current = adjustments;
  const proDevelopRef = useRef(proDevelop);
  proDevelopRef.current = proDevelop;
  const clippingShadowsRef = useRef(clippingShadows);
  clippingShadowsRef.current = clippingShadows;
  const clippingHighlightsRef = useRef(clippingHighlights);
  clippingHighlightsRef.current = clippingHighlights;
  const wbSampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cursorSampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastCursorSampleTimeRef = useRef<number>(0);
  const rawDevelopRef = useRef(rawDevelop);
  rawDevelopRef.current = rawDevelop;
  const compareModeRef = useRef(compareMode);
  compareModeRef.current = compareMode;
  const splitPosRef = useRef(splitPos);
  splitPosRef.current = splitPos;
  const isPressHoldingRef = useRef(isPressHolding);
  isPressHoldingRef.current = isPressHolding;

  useEffect(() => {
    if (!image) {
      useUIStore.getState().setCursorRgb(null);
    }
  }, [image]);

  useEffect(() => {
    startMaskBridge();
    startMaskLayerBridge();
  }, []);

  // Persistent ResizeObserver observing container size
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        const roundedW = Math.round(width);
        const roundedH = Math.round(height);
        setContainerSize((prev) => {
          if (prev.width === roundedW && prev.height === roundedH) return prev;
          return { width: roundedW, height: roundedH };
        });
      }
    });

    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Compute fitted display dimensions preserving aspect ratio
  const computeFittedDisplaySize = () => {
    if (!image) {
      return { width: 0, height: 0 };
    }

    const cw = containerSize.width;
    const ch = containerSize.height;

    // Use container dimensions or viewport fallback if first mount
    const availContainerW = cw > 0 ? cw : (typeof window !== 'undefined' ? window.innerWidth : 800);
    const availContainerH = ch > 0 ? ch : (typeof window !== 'undefined' ? window.innerHeight - 100 : 600);

    const pad = cw > 0 ? 0 : availContainerW < 768 ? 6 : 16;
    const availW = Math.max(10, availContainerW - pad * 2);
    const availH = Math.max(10, availContainerH - pad * 2);

    const { width: imgW, height: imgH } = geometryOutputSize(frameGeometry, image.previewWidth, image.previewHeight);

    const fitScale = Math.min(availW / imgW, availH / imgH);
    const fittedW = Math.max(1, Math.round(imgW * fitScale));
    const fittedH = Math.max(1, Math.round(imgH * fitScale));

    return {
      width: fittedW,
      height: fittedH,
    };
  };

  const displaySize = computeFittedDisplaySize();
  const fittedSizeRef = useRef(displaySize);
  fittedSizeRef.current = displaySize;

  // Plans at the actual preview surface size; cached by state identity + size so
  // slider edits replan once and untouched frames reuse the rasterized depth.
  // WO-HF-01.3: the subject matte is part of the plan identity, so a refined
  // stroke re-plans and shows in the next frame without a manual refresh.
  const lensDepthBufferRef = useRef<Float32Array | null>(null);
  const resolveLensStage = useCallback((state: typeof lensBlur | undefined, width: number, height: number): LensBlurPlan | null => {
    const renderer = rendererRef.current;
    if (!state?.enabled || !renderer?.isReady() || width <= 0 || height <= 0) return null;
    const maxTextureSize = renderer.getMaxTextureSize();
    const matte = useMaskUiStore.getState();
    // Identity of the matte buffer (not of a freshly built wrapper object) is the
    // cache key: otherwise every frame replanned and re-uploaded the depth field.
    const alphaData = matte.matteAlpha;
    const alpha = alphaData
      ? { width: matte.matteWidth, height: matte.matteHeight, data: alphaData }
      : null;
    // WO-HF-02 · WO-03: the depth field is the other half of the plan identity.
    // A new field (or a photo switch) must replan; an aperture/bokeh change does
    // too because `state` is a new object, and never re-runs inference.
    const rawDepth = useDepthUiStore.getState().field;
    // WO-HF-03 · WO-04: geometry and the guided warp move the photo, so the
    // matte and depth are read in the output frame too. Projection is cached by
    // transform, so a slider drag pays for it once, and an unwarped photo gets
    // its own buffers back untouched.
    const currentImage = imageRef.current;
    const projection = currentImage
      ? frameProjection(
          geometryRef.current,
          opticalRef.current,
          currentImage.originalHeight > 0 ? currentImage.originalWidth / currentImage.originalHeight : 1,
        )
      : null;
    const depthField = projectDepthToFrame(rawDepth, projection);
    const projectedAlpha = projectAlphaToFrame(alpha, projection);
    const cacheKey = {
      state,
      width,
      height,
      maxTextureSize,
      alpha: projectedAlpha?.data ?? null,
      depth: depthField?.data ?? null,
    };
    const cache = lensCacheRef.current;
    if (lensStageCacheMatches(cache, cacheKey)) return cache.plan;
    // Slider drags re-plan at the same size dozens of times: reuse the depth
    // buffer instead of allocating a canvas-sized Float32Array per event.
    const pixels = width * height;
    let depthBuffer = lensDepthBufferRef.current;
    if (!depthBuffer || depthBuffer.length !== pixels) {
      depthBuffer = new Float32Array(pixels);
      lensDepthBufferRef.current = depthBuffer;
    }
    const stage = planLensStage(
      { ...state, quality: 'preview' },
      { width, height },
      { maxTextureSize },
      projectedAlpha,
      { depthBuffer, depth: depthField },
    );
    lensCacheRef.current = { ...cacheKey, plan: stage.plan };
    return stage.plan;
  }, []);

  // Coalesced, latest-wins preview rendering (P0 iOS crash hotfix): a slider
  // drag collapses into one frame per animation frame instead of queueing a
  // stale frame per pointer event. See `previewRenderScheduler.ts`.
  /**
   * Preview surface cap (P0 item 4): 1024 px on a phone-class device, 2048 px on
   * desktop. A stale larger surface (an older recipe, a rotated view) is clamped
   * down instead of forcing iOS to allocate the bigger render targets.
   */
  const scheduledPreviewSize = (size: { width: number; height: number }) =>
    clampPreviewSize(size.width, size.height);

  /**
   * Lens plan with a failure boundary: a bad plan (invalid state, OOM, a
   * texture-size error) disables the blur for this frame and leaves a message,
   * so the user still sees the graded photo rather than a blank canvas.
   */
  const resolveLensStageSafely = (state: typeof lensBlur | undefined, width: number, height: number): LensBlurPlan | null => {
    // Only a *new* plan retires the notice; a cache hit means nothing changed, so
    // the message must not be cleared by merely rendering another frame.
    const previousPlan = lensCacheRef.current?.plan ?? null;
    try {
      const plan = resolveLensStage(state, width, height);
      if (plan && plan !== previousPlan && lensStageErrorRef.current) {
        lensStageErrorRef.current = false;
        setLensStageError(null);
      }
      return plan;
    } catch (error) {
      console.error('Lens blur stage failed:', error);
      lensCacheRef.current = null;
      lensDepthBufferRef.current = null;
      lensStageErrorRef.current = true;
      setLensStageError('Lens blur could not run on this device; showing the unblurred preview.');
      return null;
    }
  };
  const schedulerRef = useRef<PreviewRenderScheduler | null>(null);
  const lensStageErrorRef = useRef(false);
  const lensFailureSeenRef = useRef(0);
  const renderNowRef = useRef<() => void>(() => undefined);
  const renderNow = useCallback(() => {
      const renderer = rendererRef.current;
      if (!renderer || !renderer.isReady() || !imageRef.current) return;

      try {
        const effectiveMode = isPressHoldingRef.current ? 'original' : compareModeRef.current;
        const current=imageRef.current,canvas=canvasRef.current;
        const draft=draftRef.current&&sharpRef.current.mode==='advanced'&&(sharpRef.current.amount>0||maskRef.current)&&effectiveMode!=='original';
        const out=geometryOutputSize(geometryRef.current,current.previewWidth,current.previewHeight);
        const preview=scheduledPreviewSize(
          sharpeningPreviewSize(out.width,out.height,fittedSizeRef.current.width,fittedSizeRef.current.height,useEditorStore.getState().zoom,draft),
        );
        const target=preview;
        if(canvas&&(canvas.width!==target.width||canvas.height!==target.height)){canvas.width=target.width;canvas.height=target.height;}
        const pipelineBackend=pipelineBackendRef.current??(pipelineBackendRef.current=createWebGLPipelineBackend(renderer));
        // A failing lens plan must never take the frame down with it: the graded
        // preview is drawn instead and the panel shows why (P0 item 8).
        const lensStage = effectiveMode === 'none'
          ? resolveLensStageSafely(lensRef.current, canvas?.width ?? target.width, canvas?.height ?? target.height)
          : null;
        // WO-HF-04.1: mask layers are compiled once per alpha edit (cached by
        // photo, projection, matte and alpha revision). The renderer samples the
        // same low-resolution grid with bilinear filtering for preview and
        // export, so no full-size mask texture exists at all (FIX-04).
        const matte = useMaskUiStore.getState();
        const maskRuntime = compileMaskLayersForPhoto({
          state: maskLayersRef.current,
          image: current,
          geometry: geometryRef.current,
          optical: opticalRef.current,
          matteAlpha: matte.matteAlpha,
          matteWidth: matte.matteWidth,
          matteHeight: matte.matteHeight,
          matteVersion: matte.matteVersion,
          mattePhotoKey: matte.mattePhotoKey,
        });
        runRenderPipelineSync({
          target:'preview',
          width:canvas?.width??1,
          height:canvas?.height??1,
          dpr:typeof window!=='undefined'?window.devicePixelRatio||1:1,
          source:current.previewCanvas,
          sourceWidth:current.previewWidth,
          sourceHeight:current.previewHeight,
          registry:renderRegistryRef.current,
          settings: {
            ...composeDevelop({
              adjustments: adjustmentsRef.current,
              camera: cameraRef.current,
              curves: curvesRef.current,
              colorMixer:mixerRef.current,
              sharpening:sharpRef.current,
              filmId: filmIdRef.current,
              geometry: geometryRef.current,
              optical: opticalRef.current ?? undefined,
              localAdjustments: localRef.current,
              lensBlur: lensRef.current,
              proDevelop: proDevelopRef.current,
            }, rawDevelopStateFromInfo(rawDevelopRef.current), { developBaked: true }),
            ...(lensStage ? { lensStage } : {}),
            maskLayerCompiled: maskRuntime.compiled,
            proDevelop: proDevelopRef.current,
            clipping: {
              shadows: clippingShadowsRef.current,
              highlights: clippingHighlightsRef.current,
            },
          } as RenderSettings & { clipping?: { shadows: boolean; highlights: boolean } },
          extras:{
            sharpeningDraft:draftRef.current,sharpeningMask:maskRef.current,sourceWidth:imageRef.current.originalWidth,sourceHeight:imageRef.current.originalHeight,
            mixerVisualize:visualizeRef.current,
            compareMode: effectiveMode,
            splitPos: splitPosRef.current,
            seed: 42.0,
            clipping: {
              shadows: clippingShadowsRef.current,
              highlights: clippingHighlightsRef.current,
            },
          } as PreviewRequestFlags & { clipping?: { shadows: boolean; highlights: boolean } },
        },pipelineBackend);
        window.dispatchEvent(new Event('film-preview-rendered'));
        // The renderer swallows lens-pass failures so the photo still draws;
        // surface them once per new failure instead of leaving the user
        // wondering why the blur did nothing (P0 item 8).
        if (renderer.lensFailures !== lensFailureSeenRef.current) {
          lensFailureSeenRef.current = renderer.lensFailures;
          lensStageErrorRef.current = true;
          setLensStageError(
            renderer.lensFailureText || 'Lens blur could not run on this device; showing the unblurred preview.',
          );
        }
        if (isToneCurveOpenRef.current && !histogramTimer.current) histogramTimer.current = setTimeout(()=>{
          histogramTimer.current = null;
          const canvas = canvasRef.current;
          if (!canvas || !isToneCurveOpenRef.current) return;
          const sample = histogramCanvas.current ||= document.createElement('canvas');
          sample.width = 192; sample.height = Math.max(1,Math.round(192*canvas.height/canvas.width));
          sample.height = Math.min(sample.height,192);
          const ctx=sample.getContext('2d',{willReadFrequently:true});
          if(ctx){ctx.drawImage(canvas,0,0,sample.width,sample.height);setHistogram(histogramFromPixels(ctx.getImageData(0,0,sample.width,sample.height).data));}
        },120);
        setRendererError(null);
      } catch (err: any) {
        console.error('Render failure:', err);
        setRendererError('WebGL render error. Please reload.');
      }
  }, [resolveLensStage]);
  renderNowRef.current = renderNow;

  const requestRender = useCallback(() => {
    if (!schedulerRef.current) {
      schedulerRef.current = createPreviewRenderScheduler(() => renderNowRef.current());
    }
    schedulerRef.current.request();
  }, []);

  // Stable Canvas Callback Ref: initializes WebGL2 precisely once per canvas instance
  const handleCanvasRef = useCallback((node: HTMLCanvasElement | null) => {
    if (!node) {
      if (rendererRef.current) {
        rendererRef.current.destroy();
        rendererRef.current = null;
      }
      pipelineBackendRef.current = null;
      canvasRef.current = null;
      return;
    }

    canvasRef.current = node;

    const renderer = new WebGL2FilmRenderer(node, () => {
      // WebGL context restored recovery
      const curImg = imageRef.current;
      if (curImg && rendererRef.current) {
        rendererRef.current.setImage(curImg.previewCanvas, curImg.previewWidth, curImg.previewHeight);
        pipelineBackendRef.current?.resetSourceStage();
        if (currentLutRef.current) {
          rendererRef.current.setLut(currentLutRef.current);
        }
        requestRender();
      }
    });

    if (!renderer.isReady()) {
      setRendererError('WebGL2 context could not be initialized.');
      return;
    }

    rendererRef.current = renderer;
    pipelineBackendRef.current = createWebGLPipelineBackend(renderer);

    const curImg = imageRef.current;
    if (curImg) {
      const out = geometryOutputSize(geometryRef.current, curImg.previewWidth, curImg.previewHeight);
      // Same device cap as the render loop: the initial surface must not be the
      // only one that is too large for iOS.
      const capped = scheduledPreviewSize(out);
      node.width = capped.width;
      node.height = capped.height;
      renderer.setImage(curImg.previewCanvas, curImg.previewWidth, curImg.previewHeight);
    }

    if (currentLutRef.current) {
      renderer.setLut(currentLutRef.current);
    }
    requestRender();
  }, [requestRender]);

  // Load active film LUT
  useEffect(() => {
    const profile = FILM_PROFILES[activeFilmId];
    if (!profile) return;

    let isCancelled = false;
    setRendererError(null);
    loadCubeLut(profile.lutFile)
      .then((lut) => {
        if (isCancelled) return;
        currentLutRef.current = lut;
        lutFilmRef.current=activeFilmId;
        if (rendererRef.current && rendererRef.current.isReady()) {
          rendererRef.current.setLut(lut);
          requestRender();
        }
      })
      .catch((err) => {
        if (isCancelled) return;
        console.error('Failed to load LUT:', err);
        setRendererError(`Failed to load ${profile.name} LUT`);
      });

    return () => {
      isCancelled = true;
    };
  }, [activeFilmId, requestRender]);

  // Update canvas backing-store & texture when image changes
  useEffect(() => {
    if (!image) return;

    const canvas = canvasRef.current;
    const renderer = rendererRef.current;

    if (canvas) {
      const out = geometryOutputSize(useEditorStore.getState().geometry, image.previewWidth, image.previewHeight);
      canvas.width = out.width;
      canvas.height = out.height;
    }

    if (renderer && renderer.isReady()) {
      // FIX-04 — new photo, new mask grid: drop the old mask textures and the
      // plan/canvas caches before the first frame of this photo.
      pipelineBackendRef.current?.resetSourceStage();
      renderer.setImage(image.previewCanvas, image.previewWidth, image.previewHeight);
      if (currentLutRef.current) {
        renderer.setLut(currentLutRef.current);
      }
      requestRender();
    }
  }, [image, requestRender]);

  // Render on adjustments or comparison mode changes without recreating textures
  useEffect(() => {
    requestRender();
  }, [activeFilmId, camera, sharpening,sharpeningMask,isSharpeningDragging,colorMixer, isColorMixerOpen, mixerVisualize, mixerPointId, curves, isToneCurveOpen, adjustments, proDevelop, clippingShadows, clippingHighlights, geometry, optical, localAdjustments, maskLayers, lensBlur, compareMode, isPressHolding, splitPos, matteVersion, depthFieldVersion, objectSolveVersion, requestRender]);

  // Step zoom around center helper
  const zoomByStep = useCallback((factor: number) => {
    const currentZoom = zoomRef.current;
    const currentPan = panRef.current;
    const nextZoom = Math.min(8.0, Math.max(1.0, currentZoom * factor));
    if (Math.abs(nextZoom - currentZoom) < 0.001) return;

    const ratio = nextZoom / currentZoom;
    const rawPanX = -ratio * -currentPan.x;
    const rawPanY = -ratio * -currentPan.y;

    const fw = fittedSizeRef.current.width;
    const fh = fittedSizeRef.current.height;
    const cw = containerSize.width;
    const ch = containerSize.height;

    const clamped = clampPan(
      { x: rawPanX, y: rawPanY },
      nextZoom,
      fw,
      fh,
      cw,
      ch
    );

    setZoomAndPan(nextZoom, clamped);
  }, [containerSize, setZoomAndPan]);

  // Native Wheel Listener for cursor-centered zooming
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !image) return;

    const handleWheelNative = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest('[data-photo-overlay]')) return;
      e.preventDefault();
      const currentZoom = zoomRef.current;
      const currentPan = panRef.current;

      const delta = -e.deltaY;
      const zoomSpeed = 0.002;
      const factor = Math.exp(delta * zoomSpeed);
      const nextZoom = Math.min(8.0, Math.max(1.0, currentZoom * factor));

      if (Math.abs(nextZoom - currentZoom) < 0.001) return;

      const rect = el.getBoundingClientRect();
      const viewportCenterX = rect.left + rect.width / 2;
      const viewportCenterY = rect.top + rect.height / 2;

      const cursorX = e.clientX - viewportCenterX;
      const cursorY = e.clientY - viewportCenterY;
      const ratio = nextZoom / currentZoom;

      const rawPanX = cursorX - ratio * (cursorX - currentPan.x);
      const rawPanY = cursorY - ratio * (cursorY - currentPan.y);

      const fw = fittedSizeRef.current.width;
      const fh = fittedSizeRef.current.height;

      const clamped = clampPan(
        { x: rawPanX, y: rawPanY },
        nextZoom,
        fw,
        fh,
        rect.width,
        rect.height
      );

      setZoomAndPan(nextZoom, clamped);
    };

    el.addEventListener('wheel', handleWheelNative, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleWheelNative);
    };
  }, [image, setZoomAndPan]);

  // Keyboard Shortcuts (F = Fit, 0 = Fit, + = Zoom In, - = Zoom Out)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (['INPUT', 'TEXTAREA'].includes(activeEl.tagName) ||
          activeEl.getAttribute('contenteditable') === 'true')
      ) {
        return;
      }

      if (e.key === 'f' || e.key === 'F' || e.key === '0') {
        e.preventDefault();
        resetZoomPan();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomByStep(1.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomByStep(0.8);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [resetZoomPan, zoomByStep]);

  // Pointer interactions for Split Divider
  const handleSplitPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setIsDraggingSplit(true);
  };

  const updateSplitFromClientX = (clientX: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const pos = (clientX - rect.left) / rect.width;
    setSplitPos(Math.min(0.99, Math.max(0.01, pos)));
  };

  const pickWhiteBalanceAt = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
      useUIStore.getState().setWbDropperActive(false);
      return;
    }

    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      useUIStore.getState().setWbDropperActive(false);
      return;
    }

    const u = (clientX - rect.left) / rect.width;
    const v = (clientY - rect.top) / rect.height;
    const px = Math.max(0, Math.min(canvas.width - 1, Math.floor(u * canvas.width)));
    const py = Math.max(0, Math.min(canvas.height - 1, Math.floor(v * canvas.height)));

    const sw = Math.min(3, canvas.width);
    const sh = Math.min(3, canvas.height);
    const sx = Math.max(0, Math.min(canvas.width - sw, px - 1));
    const sy = Math.max(0, Math.min(canvas.height - sh, py - 1));

    const hasOpaqueSample = (buf: Uint8ClampedArray | Uint8Array | null): boolean => {
      if (!buf || buf.length < 4) return false;
      for (let i = 3; i < buf.length; i += 4) {
        if (buf[i] !== 0) return true;
      }
      return false;
    };

    let pixelData: Uint8ClampedArray | Uint8Array | null = null;
    try {
      const sampleCanvas =
        wbSampleCanvasRef.current ??
        (wbSampleCanvasRef.current = document.createElement('canvas'));
      if (sampleCanvas.width !== sw) sampleCanvas.width = sw;
      if (sampleCanvas.height !== sh) sampleCanvas.height = sh;
      const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.clearRect(0, 0, sw, sh);
        ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
        pixelData = ctx.getImageData(0, 0, sw, sh).data;
      }
    } catch {
      pixelData = null;
    }

    if (!hasOpaqueSample(pixelData) && rendererRef.current?.isReady()) {
      try {
        const glY = Math.max(0, Math.min(canvas.height - sh, canvas.height - sy - sh));
        pixelData = rendererRef.current.readPixels(sx, glY, sw, sh);
      } catch {
        pixelData = null;
      }
    }

    if (pixelData && pixelData.length >= 4) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let count = 0;
      for (let i = 0; i < pixelData.length; i += 4) {
        if (pixelData[i + 3] === 0) continue;
        sumR += pixelData[i];
        sumG += pixelData[i + 1];
        sumB += pixelData[i + 2];
        count++;
      }
      if (count > 0) {
        const avgR = sumR / count;
        const avgG = sumG / count;
        const avgB = sumB / count;
        const editor = useEditorStore.getState();
        const next = solveWhiteBalanceFromRgb(
          avgR,
          avgG,
          avgB,
          editor.adjustments.temperature,
          editor.adjustments.tint,
        );
        editor.setAdjustment('temperature', next.temperature);
        editor.setAdjustment('tint', next.tint);
      }
    }

    useUIStore.getState().setWbDropperActive(false);
  }, []);

  const updateCursorRgbAt = useCallback((clientX: number, clientY: number) => {
    if (!imageRef.current) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastCursorSampleTimeRef.current < 120) return;

    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;

    try {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      if (
        clientX < rect.left ||
        clientX >= rect.right ||
        clientY < rect.top ||
        clientY >= rect.bottom
      ) {
        if (useUIStore.getState().cursorRgb !== null) {
          useUIStore.getState().setCursorRgb(null);
        }
        return;
      }

      lastCursorSampleTimeRef.current = now;
      const u = (clientX - rect.left) / rect.width;
      const v = (clientY - rect.top) / rect.height;
      const px = Math.max(0, Math.min(canvas.width - 1, Math.floor(u * canvas.width)));
      const py = Math.max(0, Math.min(canvas.height - 1, Math.floor(v * canvas.height)));

      const sampleCanvas =
        cursorSampleCanvasRef.current ??
        (cursorSampleCanvasRef.current = document.createElement('canvas'));
      if (sampleCanvas.width !== 1) sampleCanvas.width = 1;
      if (sampleCanvas.height !== 1) sampleCanvas.height = 1;
      const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      ctx.clearRect(0, 0, 1, 1);
      ctx.drawImage(canvas, px, py, 1, 1, 0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      if (data.length >= 3) {
        useUIStore.getState().setCursorRgb({
          r: data[0],
          g: data[1],
          b: data[2],
        });
      }
    } catch {
      // Ignore readback failures in headless/mock canvas environments
    }
  }, []);

  const handlePointerLeave = useCallback(() => {
    useUIStore.getState().setCursorRgb(null);
  }, []);

  // Pointer & Gesture Handling
  const handlePointerDown = (e: React.PointerEvent) => {
    if (isDraggingSplit) return;
    if (useUIStore.getState().wbDropperActive) {
      e.stopPropagation();
      return;
    }

    if (e.pointerType === 'touch') {
      activeTouchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activeTouchesRef.current.size === 1) {
        // Single touch: double tap detection
        const now = Date.now();
        if (now - lastTapTimeRef.current < 300) {
          lastTapTimeRef.current = 0;
          if (zoom > 1.05) {
            resetZoomPan();
          } else {
            // Moderate 2.5x zoom centered at tap position
            const container = containerRef.current;
            if (container) {
              const rect = container.getBoundingClientRect();
              const cx = e.clientX - (rect.left + rect.width / 2);
              const cy = e.clientY - (rect.top + rect.height / 2);
              const targetZoom = 2.5;
              const ratio = targetZoom / zoom;
              const rawPanX = cx - ratio * (cx - pan.x);
              const rawPanY = cy - ratio * (cy - pan.y);
              const clamped = clampPan(
                { x: rawPanX, y: rawPanY },
                targetZoom,
                displaySize.width,
                displaySize.height,
                containerSize.width,
                containerSize.height
              );
              setZoomAndPan(targetZoom, clamped);
            }
          }
          return;
        }
        lastTapTimeRef.current = now;

        if (zoom > 1.01) {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          setIsPanning(true);
          panStartRef.current = { x: e.clientX - pan.x, y: e.clientY - pan.y };
        }
      } else if (activeTouchesRef.current.size === 2) {
        // Pinch zoom start
        const touches = Array.from(activeTouchesRef.current.values());
        const dist = Math.hypot(touches[0].x - touches[1].x, touches[0].y - touches[1].y);
        const midX = (touches[0].x + touches[1].x) / 2;
        const midY = (touches[0].y + touches[1].y) / 2;
        pinchStartRef.current = {
          dist,
          midX,
          midY,
          zoom,
          pan,
        };
        setIsPanning(false);
      }
    } else {
      // Mouse interaction: pan when zoomed in
      if (e.button === 0 && zoom > 1.01) {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        setIsPanning(true);
        panStartRef.current = { x: e.clientX - pan.x, y: e.clientY - pan.y };
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (isDraggingSplit) {
      updateSplitFromClientX(e.clientX);
      return;
    }

    if (e.pointerType === 'touch' && activeTouchesRef.current.has(e.pointerId)) {
      activeTouchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activeTouchesRef.current.size === 2 && pinchStartRef.current) {
        const touches = Array.from(activeTouchesRef.current.values());
        const newDist = Math.hypot(touches[0].x - touches[1].x, touches[0].y - touches[1].y);
        const newMidX = (touches[0].x + touches[1].x) / 2;
        const newMidY = (touches[0].y + touches[1].y) / 2;
        const scale = newDist / pinchStartRef.current.dist;
        const targetZoom = Math.min(8.0, Math.max(1.0, pinchStartRef.current.zoom * scale));

        const container = containerRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          const vcx = rect.left + rect.width / 2;
          const vcy = rect.top + rect.height / 2;
          const cursorX = newMidX - vcx;
          const cursorY = newMidY - vcy;
          const ratio = targetZoom / pinchStartRef.current.zoom;
          const rawPanX = cursorX - ratio * (cursorX - pinchStartRef.current.pan.x) + (newMidX - pinchStartRef.current.midX);
          const rawPanY = cursorY - ratio * (cursorY - pinchStartRef.current.pan.y) + (newMidY - pinchStartRef.current.midY);

          const clamped = clampPan(
            { x: rawPanX, y: rawPanY },
            targetZoom,
            displaySize.width,
            displaySize.height,
            containerSize.width,
            containerSize.height
          );
          setZoomAndPan(targetZoom, clamped);
        }
        return;
      }
    }

    if (isPanning) {
      const nextX = e.clientX - panStartRef.current.x;
      const nextY = e.clientY - panStartRef.current.y;
      const clamped = clampPan(
        { x: nextX, y: nextY },
        zoom,
        displaySize.width,
        displaySize.height,
        containerSize.width,
        containerSize.height
      );
      setPan(clamped);
      return;
    }

    if (image && e.pointerType !== 'touch') {
      updateCursorRgbAt(e.clientX, e.clientY);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (e.pointerType === 'touch') {
      activeTouchesRef.current.delete(e.pointerId);
      if (activeTouchesRef.current.size < 2) {
        pinchStartRef.current = null;
      }
      if (activeTouchesRef.current.size === 0) {
        setIsPanning(false);
        setIsDraggingSplit(false);
      }
    } else {
      setIsPanning(false);
      setIsDraggingSplit(false);
    }
  };

  const sampleMixerColor=(clientX:number,clientY:number):HSL|null=>{
    const canvas=canvasRef.current,renderer=rendererRef.current,state=useEditorStore.getState();
    if(!canvas||!renderer?.isReady()||lutFilmRef.current!==state.activeFilmId)return null;
    const rect=canvas.getBoundingClientRect(),u=(clientX-rect.left)/rect.width,v=(clientY-rect.top)/rect.height;
    if(u<0||u>1||v<0||v>1)return null;
    const x=Math.min(canvas.width-1,Math.floor(u*canvas.width)),y=Math.min(canvas.height-1,Math.floor(v*canvas.height));
    const options={sharpening:state.sharpening,sharpeningMask:state.sharpeningMask,sourceWidth:state.image?.originalWidth,sourceHeight:state.image?.originalHeight,adjustments:composeDevelop({adjustments:state.adjustments},rawDevelopStateFromInfo(state.rawDevelop),{developBaked:true}).adjustments,proDevelop:proDevelopRef.current,camera:state.camera,curves:state.curves,colorMixer:state.colorMixer,filmId:state.activeFilmId,compareMode:compareModeRef.current,splitPos:splitPosRef.current,seed:42,mixerVisualize:visualizeRef.current};
    try{
      renderer.render({...options,compareMode:'none',mixerReference:true,mixerVisualize:null});
      const sx=Math.max(0,x-1),sy=Math.max(0,canvas.height-1-y-1),w=Math.min(3,canvas.width-sx),h=Math.min(3,canvas.height-sy);
      const pixels=renderer.readPixels(sx,sy,w,h);if(!pixels)return null;
      const rgb=[0,0,0];let count=0;for(let i=0;i<pixels.length;i+=4){if(pixels[i+3]<128)continue;for(let c=0;c<3;c++)rgb[c]+=pixels[i+c]/255;count++;}
      return count?rgb.map(v=>v/count) as HSL:null;
    }finally{
      const lensStage = compareModeRef.current==='none' ? resolveLensStage(lensRef.current, canvas.width, canvas.height) : null;
      renderer.render({
        ...options,
        clipping: {
          shadows: clippingShadowsRef.current,
          highlights: clippingHighlightsRef.current,
        },
        ...(lensStage ? { lensStage } : {}),
      });
    }
  };
  const applyTarget=(delta:number,commit:boolean,current=false)=>{
    const gesture=mixerGesture.current;if(!gesture)return;
    const state=useEditorStore.getState(),next=normalizeColorMixer(current?state.colorMixer:gesture.basis);
    next.enabled=true;
    MIXER_COLORS.forEach((c,i)=>{next.bands[c][gesture.axis]+=delta*gesture.weights[i];});
    state.setColorMixer(next,commit);
  };
  const mixerDown=(e:React.PointerEvent<HTMLDivElement>)=>{
    e.preventDefault();e.stopPropagation();if(mixerGesture.current?.pointerId!=null)return;
    const state=useEditorStore.getState(),rgb=sampleMixerColor(e.clientX,e.clientY);
    if(!rgb){state.setMixerUI({mixerMessage:'사진 안의 색을 선택하세요. 필터가 준비된 후 다시 시도할 수 있습니다.'});return;}
    const hsl=rgbToHsl(rgb);
    if(Math.max(...rgb)-Math.min(...rgb)<.01){state.setMixerUI({mixerMessage:'회색 영역입니다. 색이 있는 부분을 선택하세요.'});return;}
    if(state.mixerTool==='eyedropper'){
      if(state.colorMixer.points.length>=8)return;
      const next=normalizeColorMixer(state.colorMixer),p=pointFromColor(rgb,next.points.length);next.points.push(p);state.setColorMixer(next);state.setMixerUI({mixerPointId:p.id,mixerTool:'none',mixerMessage:''});return;
    }
    const weights=mixerBandWeights(hsl[0]);
    mixerGesture.current={pointerId:e.pointerId,y:e.clientY,basis:normalizeColorMixer(state.colorMixer),weights,axis:state.mixerAxis};
    state.setMixerUI({mixerColor:MIXER_COLORS[weights.indexOf(Math.max(...weights))],mixerMessage:`${state.mixerAxis} · ${MIXER_COLORS[weights.indexOf(Math.max(...weights))]}`});
    e.currentTarget.focus();e.currentTarget.setPointerCapture(e.pointerId);
  };
  const mixerMove=(e:React.PointerEvent)=>{e.stopPropagation();const g=mixerGesture.current;if(g?.pointerId===e.pointerId)applyTarget((g.y-e.clientY)*.5,false);};
  const commitMixerGesture=()=>{const state=useEditorStore.getState();state.setColorMixer(state.colorMixer);};
  const mixerUp=(e:React.PointerEvent)=>{e.stopPropagation();const g=mixerGesture.current;if(g?.pointerId!==e.pointerId)return;applyTarget((g.y-e.clientY)*.5,true);g.pointerId=null;};

  const baseFilm = FILM_PROFILES[activeFilmId];
  const preset = getMargarinePreset(activePresetId);
  const currentFilm = preset ? { ...baseFilm, name: preset.name, style: 'MARGARINE', id: 'MARGARINE' } : baseFilm;

  // Dropping a video anywhere on the canvas opens the video workspace; image
  // drops keep the browser's existing behavior (only the empty-state dropzone accepts them).
  const draggedVideo = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.items ?? []).some((item) => item.kind === 'file' && item.type.startsWith('video/'))
    || Array.from(e.dataTransfer.files ?? []).some((file) => isWorkspaceVideo(file.name));
  const handleVideoDragOver = (e: React.DragEvent) => {
    if (!draggedVideo(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!videoDragOver) setVideoDragOver(true);
  };
  const handleVideoDrop = (e: React.DragEvent) => {
    const file = Array.from(e.dataTransfer.files ?? []).find((candidate) => isWorkspaceVideo(candidate.name));
    setVideoDragOver(false);
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    useWorkspaceStore.getState().openVideoFile(file);
  };

  return (
    <main
      onDragOver={handleVideoDragOver}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setVideoDragOver(false); }}
      onDrop={handleVideoDrop}
      className={`flex-1 min-w-0 min-h-0 flex flex-col bg-[var(--ui-bg-08090d)] relative overflow-hidden select-none ${videoDragOver ? 'outline outline-2 -outline-offset-2 outline-amber-400/80' : ''}`}>
      {videoDragOver && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center">
          <span className="rounded-full border border-amber-400/70 bg-[var(--ui-bg-121722)] px-3 py-1 text-xs font-semibold text-[color:var(--ui-text-amber-300)] shadow-lg">Drop video to open the video workspace</span>
        </div>
      )}
      {/* Canvas Viewport Area — PERSISTENT CONTAINER OBSERVED BY RESIZEOBSERVER */}
      <div
        ref={containerRef}
        data-testid="image-workspace"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        className={`flex-1 min-w-0 min-h-0 p-1.5 md:p-4 relative flex items-center justify-center overflow-hidden ${
          !image
            ? ''
            : wbDropperActive
            ? 'cursor-crosshair'
            : zoom > 1.01
            ? isPanning
              ? 'cursor-grabbing'
              : 'cursor-grab'
            : 'cursor-default'
        }`}
      >
        {wbDropperActive && (
          <div
            data-testid="wb-dropper-banner"
            role="status"
            className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-20 max-w-[calc(100%-1.5rem)] truncate rounded-full border border-amber-500/50 bg-[var(--ui-bg-121722)]/90 backdrop-blur-md px-3 py-1 text-xs font-medium text-[color:var(--ui-text-amber-300)] shadow-lg"
          >
            Click a neutral gray area to set White Balance (Esc to cancel)
          </div>
        )}
        {image&&<div aria-hidden="true" className="absolute inset-0 touch-none"/>}
        {!image ? (
          <ImageDropzone />
        ) : (
          <>
            {/* Render container with pan/zoom transform. The canvas stays its
                direct child so canvas.parentElement is the scaled element. */}
            <div
              style={{
                width: `${displaySize.width}px`,
                height: `${displaySize.height}px`,
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                transformOrigin: 'center center',
                transition: isPanning || isDraggingSplit || activeTouchesRef.current.size > 1 ? 'none' : 'transform 0.05s ease-out',
              }}
              className="relative shadow-2xl flex-shrink-0 touch-none"
            >
              <canvas
                ref={handleCanvasRef}
                onPointerDown={(e) => {
                  if (useUIStore.getState().wbDropperActive && (e.button === 0 || e.pointerType === 'touch')) {
                    e.preventDefault();
                    e.stopPropagation();
                    pickWhiteBalanceAt(e.clientX, e.clientY);
                  }
                }}
                onClick={(e) => {
                  if (useUIStore.getState().wbDropperActive) {
                    e.preventDefault();
                    e.stopPropagation();
                    pickWhiteBalanceAt(e.clientX, e.clientY);
                  }
                }}
                style={{
                  width: `${displaySize.width}px`,
                  height: `${displaySize.height}px`,
                }}
                className="rounded border border-[color:var(--ui-border-1e2430)] bg-[var(--ui-bg-11141a)] block shadow-lg"
              />
              {/* WO-HF-03: guide lines live on the photo itself, so the drag
                  maps straight to the pixels the source stage samples. */}
              {image && isFeatureVisible('guidedUpright') && (
                <GuidedUprightOverlay className="z-10" />
              )}
              {/* WO-HF-04: mask preview + brush/eyedropper live on the photo. */}
              {image && isFeatureVisible('localMasksV2') && <MaskLayerOverlay />}
              <CropOverlay
                active={cropOverlayOpen && !!image}
                onDone={() => setCropOverlayOpen(false)}
              />
              <SpotHealOverlay />
              {/* Local Masks overlay has no renderer: the panel and its canvas
                  entry point were deleted (not CSS-hidden) and
                  FEATURE_VISIBILITY keeps it off on PC and mobile. */}
              {image && isFeatureVisible('subjectMatteLensBlur') && isLensBlurDepthEditing && (
                <LensBlurOverlay
                  className="z-10"
                  depthMask={null}
                  hidden={isPressHolding || compareMode === 'original'}
                  brushRadius={lensBrushRadius}
                  mode={lensPaintMode}
                  matteActive={matteAlpha !== null}
                  matteAdd={lensBlur.matteAdd ?? null}
                  matteErase={lensBlur.matteErase ?? null}
                  onMatteAddChange={(matteAdd) =>
                    useEditorStore.getState().setLensBlur({ matteAdd }, false)
                  }
                  onMatteEraseChange={(matteErase) =>
                    useEditorStore.getState().setLensBlur({ matteErase }, false)
                  }
                  onDragStart={() => useEditorStore.getState().setLensBlur({}, false)}
                  onDragEnd={() => useEditorStore.getState().setLensBlur({}, true)}
                />
              )}

              {/* Interactive Split Divider Handle (placed over actual image display rect) */}
              {compareMode === 'split' && (
                <div
                  style={{ left: `${splitPos * 100}%` }}
                  onPointerDown={handleSplitPointerDown}
                  className="absolute top-0 bottom-0 w-8 -ml-4 flex items-center justify-center cursor-ew-resize z-20 group"
                >
                  <div className="w-[2px] h-full bg-white/95 shadow-[0_0_8px_rgba(0,0,0,0.8)] group-hover:bg-amber-400 transition-colors" />
                  <div className="w-6 h-6 rounded-full bg-[var(--ui-bg-12161f)] text-[color:var(--ui-text-amber-400)] shadow-xl flex items-center justify-center text-[10px] font-bold border border-amber-500/70 absolute group-hover:scale-115 transition-transform">
                    ↔
                  </div>
                </div>
              )}
            </div>

            {isColorMixerOpen&&mixerTool!=='none'&&<div data-testid="mixer-photo-tool" data-photo-overlay tabIndex={0} aria-label={mixerTool==='eyedropper'?'Pick a photo color':'Drag photo color to adjust'} className="absolute inset-0 z-10 cursor-crosshair touch-none outline-none" onPointerDown={mixerDown} onPointerMove={mixerMove} onPointerUp={mixerUp} onPointerCancel={e=>{e.stopPropagation();const g=mixerGesture.current;if(g?.pointerId===e.pointerId){commitMixerGesture();g.pointerId=null;}}} onKeyDown={e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();e.stopPropagation();applyTarget((e.key==='ArrowUp'?1:-1)*(e.shiftKey?10:1),true,true);}}}/>}
            {image && isFeatureVisible('subjectMatteLensBlur') && isLensBlurDepthEditing && (
              <div
                data-testid="floating-matte-brush-bar"
                className="absolute bottom-3 left-1/2 z-30 -translate-x-1/2 flex w-[calc(100%-1.5rem)] max-w-md flex-wrap items-center justify-center gap-1.5 rounded-xl border border-[color:var(--ui-border-2b3548)] bg-[var(--ui-bg-141822)]/95 px-2.5 py-2 text-[11px] shadow-xl backdrop-blur"
              >
                <button
                  type="button"
                  onClick={() => useMaskUiStore.getState().setLensPaintMode('subject')}
                  aria-pressed={lensPaintMode === 'subject'}
                  className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    lensPaintMode === 'subject'
                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-500 dark:text-indigo-300'
                      : 'border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)]'
                  }`}
                >
                  + Add
                </button>
                <button
                  type="button"
                  onClick={() => useMaskUiStore.getState().setLensPaintMode('erase')}
                  aria-pressed={lensPaintMode === 'erase'}
                  className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    lensPaintMode === 'erase'
                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-500 dark:text-indigo-300'
                      : 'border-[color:var(--ui-border-2b3548)] text-[color:var(--ui-text-slate200)]'
                  }`}
                >
                  − Erase
                </button>
                <input
                  type="range"
                  aria-label="Brush size"
                  min={0.02}
                  max={0.4}
                  step={0.01}
                  value={lensBrushRadius}
                  onChange={(e) => useMaskUiStore.getState().setLensBrushRadius(Number(e.target.value))}
                  className="w-20 accent-indigo-500"
                />
                <button
                  type="button"
                  disabled={!useEditorStore.getState().canUndo}
                  onClick={() => useEditorStore.getState().undo()}
                  className="rounded-md border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] text-[color:var(--ui-text-slate200)] disabled:opacity-40"
                >
                  Undo
                </button>
                <button
                  type="button"
                  disabled={!useEditorStore.getState().canRedo}
                  onClick={() => useEditorStore.getState().redo()}
                  className="rounded-md border border-[color:var(--ui-border-2b3548)] px-2 py-1 text-[11px] text-[color:var(--ui-text-slate200)] disabled:opacity-40"
                >
                  Redo
                </button>
                <button
                  type="button"
                  data-testid="floating-matte-brush-done"
                  onClick={() => useEditorStore.getState().setLensBlurDepthEditing(false)}
                  className="rounded-md border border-indigo-600 bg-indigo-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500"
                >
                  Done
                </button>
              </div>
            )}
            <ColorMixerPanel />
            <LensBlurOverlayPanel />
            {sharpeningMask&&<button type="button" data-photo-overlay onClick={()=>useEditorStore.getState().setSharpeningMask(false)} className="absolute right-3 top-3 z-30 rounded border border-[color:var(--ui-border-slate500)] bg-[var(--ui-bg-111722)] px-2 py-1 text-xs text-[color:var(--ui-text-amber-300)]">마스크 보기 종료 ×</button>}
            <DetailLoupe />
            <>{isToneCurveOpen && <Histogram bins={histogram} />}</>
            <ToneCurveOverlay controlWidth={Math.max(32,Math.min(360,containerSize.width-24))} size={Math.max(32,Math.min(360,containerSize.width-24,containerSize.height-100,displaySize.width,displaySize.height))} />
            <CameraEffects />
            {/* Floating Active Film Tag */}
            <div className="absolute top-3 right-3 pointer-events-none hidden md:flex items-center space-x-2 bg-[var(--ui-bg-12161f)]/85 backdrop-blur-md px-3 py-1.5 rounded-full border border-[color:var(--ui-border-242b3b)] shadow-md z-10">
              <Sparkles className="w-3.5 h-3.5 text-[color:var(--ui-text-amber-400)]" />
              <span className="text-xs font-semibold text-[color:var(--ui-text-slate100)]">{currentFilm.name}</span>
              <span className="text-[10px] text-[color:var(--ui-text-slate400)] font-mono hidden sm:inline">({currentFilm.style})</span>
              <span className="text-[10px] text-[color:var(--ui-text-amber-400)] font-mono font-bold">
                {adjustments.filmStrength}%
              </span>
            </div>

            {/* Error overlay if any */}
            {rendererError && (
              <div className="absolute bottom-14 left-4 right-4 max-w-md mx-auto p-3 rounded-lg bg-red-950/90 border border-red-700 text-[color:var(--ui-text-red-200)] text-xs flex items-center gap-2 shadow-xl z-20">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{rendererError}</span>
              </div>
            )}

            {/* Lens blur gave up on this frame: the photo is still shown, unblurred. */}
            {!rendererError && lensStageError && (
              <div
                data-testid="lens-stage-error"
                role="status"
                className="absolute bottom-14 left-4 right-4 max-w-md mx-auto p-3 rounded-lg bg-amber-950/90 border border-amber-700 text-[color:var(--ui-text-amber-200)] text-xs flex items-center gap-2 shadow-xl z-20"
              >
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{lensStageError}</span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Responsive Status Bar */}
      {image && (
        <footer className="h-8 md:h-10 bg-[var(--ui-bg-0f1217)] border-t border-[color:var(--ui-border-1d222d)] px-2 md:px-4 flex items-center justify-between gap-2 z-10 flex-shrink-0 text-[10px] md:text-xs text-[color:var(--ui-text-slate400)] font-mono">
          {/* Left: Image Info */}
          <div className="hidden md:flex items-center space-x-3 min-w-0">
            <span className="truncate max-w-[200px] text-[color:var(--ui-text-slate300)] font-sans text-xs">
              {image.name}
            </span>
            <span className="text-[color:var(--ui-text-3b4455)]">|</span>
            <span>
              {image.originalWidth} × {image.originalHeight} px
            </span>
            <span className="text-[color:var(--ui-text-amber-500)]/90 text-[10px]">sRGB</span>
          </div>

          {/* Center: Comparison Controls */}
          <div className="flex items-center space-x-0.5 md:space-x-1 bg-[var(--ui-bg-161a22)] p-0.5 rounded-md md:rounded-lg border border-[color:var(--ui-border-222938)]">
            <button
              onClick={() => setCompareMode('none')}
              className={`px-1.5 py-0.5 md:px-2 md:py-1 rounded text-[10px] md:text-[11px] font-medium transition-colors ${
                compareMode === 'none' && !isPressHolding
                  ? 'bg-amber-600 text-white font-semibold'
                  : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
              }`}
            >
              Film
            </button>
            <button
              onClick={() => setCompareMode('split')}
              className={`flex items-center gap-1 px-1.5 py-0.5 md:px-2 md:py-1 rounded text-[10px] md:text-[11px] font-medium transition-colors ${
                compareMode === 'split'
                  ? 'bg-amber-600 text-white font-semibold'
                  : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
              }`}
            >
              <Columns className="w-3 h-3" /> Split
            </button>
            <button
              onPointerDown={() => setIsPressHolding(true)}
              onPointerUp={() => setIsPressHolding(false)}
              onPointerLeave={() => setIsPressHolding(false)}
              onPointerCancel={() => setIsPressHolding(false)}
              className={`flex items-center gap-1 px-1.5 py-0.5 md:px-2 md:py-1 rounded text-[10px] md:text-[11px] font-medium transition-colors ${
                isPressHolding || compareMode === 'original'
                  ? 'bg-amber-600 text-white font-semibold'
                  : 'text-[color:var(--ui-text-slate400)] hover:text-[color:var(--ui-text-slate200)]'
              }`}
              title="Press and hold to view original"
            >
              <Eye className="w-3 h-3" /> Hold
            </button>
          </div>

          {/* Right: Zoom Controls */}
          <div className="flex items-center space-x-0.5 md:space-x-1">
            <button
              onClick={() => zoomByStep(0.8)}
              className="p-1 md:p-1.5 hover:text-[color:var(--ui-text-slate200)] transition-colors"
              title="Zoom Out (-)"
              aria-label="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span
              className="w-10 md:w-12 text-center text-[10px] md:text-[11px] font-mono tabular-nums cursor-pointer hover:text-[color:var(--ui-text-amber-400)]"
              onClick={resetZoomPan}
              title="Click to reset Fit (100%)"
            >
              {Math.round(zoom * 100)}%
            </span>
            <button
              onClick={() => zoomByStep(1.25)}
              className="p-1 md:p-1.5 hover:text-[color:var(--ui-text-slate200)] transition-colors"
              title="Zoom In (+)"
              aria-label="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={resetZoomPan}
              className="p-1.5 hover:text-[color:var(--ui-text-slate200)] transition-colors hidden sm:inline-flex"
              title="Fit to Screen (F or 0)"
              aria-label="Fit to Screen"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </footer>
      )}
    </main>
  );
};
