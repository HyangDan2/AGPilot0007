/**
 * WO-HF-04 · WO-05 — mask layer editing UI state and actions.
 *
 * The layers themselves live in `editorStore.maskLayers` (history, recipes and
 * the workspace session all read them from there); this store owns what is
 * purely about the editing session: which layer is selected, which preview is
 * showing, the brush size and whether the eyedropper is armed.
 *
 * Every edit goes through `commit()` → `setMaskLayers(next, false)` while a
 * session is open, so the renderer sees it immediately and the undo stack does
 * not record it. Apply/Cancel are the editor store's transaction.
 */
import { create } from 'zustand';
import {
  LUMINANCE_PRESETS,
  MASK_SEMANTIC_CLASS_LABELS,
  MAX_COLOR_SAMPLES,
  MAX_LAYER_STROKE_POINTS,
  MAX_LAYER_STROKES,
  MAX_MASK_LAYERS,
  MAX_OBJECT_HINT_STROKES,
  MAX_SEMANTIC_CLASSES,
  MAX_SOURCES_PER_LAYER,
  emptyMaskLayerState,
  maskLayerSourceLabel,
  type LuminancePreset,
  type MaskBrushStroke,
  type MaskColorSpace,
  type MaskLayer,
  type MaskLayerAdjustmentKey,
  type MaskLayerColorSample,
  type MaskLayerSource,
  type MaskObjectRect,
  type MaskObjectSource,
  type MaskPoint,
  type MaskSemanticClass,
  type MaskSemanticSource,
  type MaskSourceMode,
  type MaskSourceType,
} from '../engine/contracts/maskLayers';
import { useEditorStore } from './editorStore';
import { ensureSubjectMatteForRestoredLayers, invalidateSubjectMatteRequests } from '../engine/optical/autoSubjectMatte';
import { resetMaskLayerRuntimeCache } from '../engine/local/maskLayerRuntime';
import {
  invalidateAllObjectCoverage,
  invalidateObjectCoverage,

  setObjectSolveListener,
} from '../engine/local/objectSelectionAsync';
import { cancelObjectSolve } from '../engine/local/objectSelectionClient';
import {
  clearFailedSemanticCoverage,
  discardSemanticInFlight,
  invalidateAllSemanticCoverage,
  setSemanticSolveListener,
} from '../engine/local/semanticSolveAsync';
import { cancelSemanticSolve } from '../engine/local/semanticSolveClient';
import {
  OBJECT_DEFAULT_COMPONENTS,
  OBJECT_DEFAULT_EDGE_SENSITIVITY,
  OBJECT_DEFAULT_ITERATIONS,
} from '../engine/local/objectSelection';

export type MaskPreviewMode = 'off' | 'overlay' | 'alpha';
export type MaskBrushMode = 'add' | 'subtract';
/**
 * WO-HF-04.2.1 · FIX-03 — the three editing states, and nothing else.
 *
 *  - `manager` : the layer list, creating a mask, select / duplicate / rename /
 *                delete. No selection tool, no slider.
 *  - `refine`  : the photo owns the screen. Only the tools the selected source
 *                actually has (Object: Rect / Foreground+ / Background− /
 *                hints; Brush: Add / Remove / Size; Color: eyedropper /
 *                tolerance; Luminance: band; Subject: the matte itself), the
 *                overlay switch, Reset / Cancel / Apply.
 *  - `adjust`  : the selected mask's sliders, opacity, invert, feather, and a
 *                way back to refine.
 *
 * The same contract is used by the PC sidebar and the mobile bar. A menu that
 * does not belong to the current state is not rendered (not CSS-hidden).
 */
export type MaskEditingStage = 'manager' | 'refine' | 'adjust';
/**
 * What a pointer drag on the photo does right now. The brush was implicit in
 * Phase 1 (any drag painted); Object Selection needs the photo for the box too,
 * so the active tool is explicit from HF-04.2 on and `brush` stays the default.
 */
export type MaskPhotoTool = 'brush' | 'object-rect' | 'object-foreground' | 'object-background';

let counter = 0;
const nextId = (prefix: string): string => {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

/** Index of the Object source on a layer, or −1 (a layer holds at most one). */
export function objectSourceIndex(layer: MaskLayer): number {
  return layer.sources.findIndex((source) => source.type === 'object');
}

/** The Object source of a layer, or null. */
export function objectSourceOf(layer: MaskLayer | null | undefined): MaskObjectSource | null {
  if (!layer) return null;
  const found = layer.sources.find((source) => source.type === 'object');
  return found && found.type === 'object' ? found : null;
}

/**
 * True when two hint strokes paint over the same place. Used so a + hint the
 * user repainted as − (or the other way round) does not keep both meanings at
 * the same cell.
 */
function strokesOverlap(a: MaskBrushStroke, b: MaskBrushStroke): boolean {
  const threshold = (a.size + b.size) * 0.5;
  const limit = threshold * threshold;
  for (const first of a.points) {
    for (const second of b.points) {
      const dx = first.x - second.x;
      const dy = first.y - second.y;
      if (dx * dx + dy * dy <= limit) return true;
    }
  }
  return false;
}

function defaultSource(type: MaskSourceType, mode: MaskSourceMode = 'add'): MaskLayerSource | null {
  switch (type) {
    case 'subject':
      return { type: 'subject', mode };
    case 'background':
      return { type: 'background', mode };
    case 'object':
      // An empty box: nothing is selected until the user drags one.
      return {
        type: 'object',
        mode,
        algorithm: 'grabcut',
        rect: { x: 0, y: 0, width: 0, height: 0 },
        components: OBJECT_DEFAULT_COMPONENTS,
        iterations: OBJECT_DEFAULT_ITERATIONS,
        edgeSensitivity: OBJECT_DEFAULT_EDGE_SENSITIVITY,
        foregroundStrokes: [],
        backgroundStrokes: [],
      };
    case 'color':
      return { type: 'color', mode, samples: [], space: 'hsv', tolerance: 0.22, softness: 0.6 };
    case 'luminance':
      return { type: 'luminance', mode, min: 0, max: 0.35, softness: 0.5 };
    case 'brush':
      return { type: 'brush', mode, strokes: [] };
    case 'semantic':
      // Sky is the category a landscape photographer reaches for first; the
      // refine screen lets them add Water, Vegetation, … on top.
      return {
        type: 'semantic',
        mode,
        classes: ['sky'],
        confidence: 0.5,
        softness: 0.5,
        perClass: [],
      };
    case 'linear-gradient':
      return {
        type: 'linear-gradient',
        mode,
        start: { x: 0.5, y: 0.15 },
        end: { x: 0.5, y: 0.65 },
        feather: 0.5,
      };
    case 'radial-gradient':
      return {
        type: 'radial-gradient',
        mode,
        center: { x: 0.5, y: 0.5 },
        radiusX: 0.3,
        radiusY: 0.3,
        rotation: 0,
        feather: 0.5,
        invertInside: false,
      };
    default:
      return null;
  }
}

/** The Semantic source of a layer, or null. */
export function semanticSourceOf(layer: MaskLayer | null | undefined): MaskSemanticSource | null {
  if (!layer) return null;
  const found = layer.sources.find((source) => source.type === 'semantic');
  return found && found.type === 'semantic' ? found : null;
}

export function maskLayerSourceSummary(layer: MaskLayer): string {
  return layer.sources
    .map((source, index) => {
      const prefix = index === 0 ? '' : source.mode === 'subtract' ? '−' : source.mode === 'intersect' ? '∩' : '+';
      if (source.type === 'semantic') {
        const classes = source.classes.map((id) => MASK_SEMANTIC_CLASS_LABELS[id]).join(', ');
        return `${prefix}Semantic: ${classes}`;
      }
      return `${prefix}${maskLayerSourceLabel(source)}`;
    })
    .join(' ');
}

export interface MaskLayerUiState {
  /** The mask editing session is open (Apply/Cancel visible). */
  editing: boolean;
  selectedLayerId: string | null;
  previewMode: MaskPreviewMode;
  brushMode: MaskBrushMode;
  /** Brush diameter as a fraction of the photo short side. */
  brushSize: number;
  brushFeather: number;
  brushFlow: number;
  eyedropper: boolean;
  /** What a pointer drag on the photo does (`brush` unless an Object tool is armed). */
  photoTool: MaskPhotoTool;
  /** FIX-03 — which of the three editing states is on screen. */
  stage: MaskEditingStage;
  /** FIX-03 — technical parameters (components, flow, softness, …) folded away. */
  advancedOpen: boolean;
  /** FIX-03 — which source of the selected layer STATE B is editing. */
  sourceIndex: number;
  setSourceIndex: (index: number) => void;
  /**
   * FIX-04 — bumped when an object solve lands or fails, so the components
   * recompile and a finished cut appears without any user input.
   */
  objectSolveVersion: number;
  /** Mobile details sheet. Folds itself while the photo is being touched. */
  detailsOpen: boolean;
  setDetailsOpen: (open: boolean) => void;
  setStage: (stage: MaskEditingStage) => void;
  setAdvancedOpen: (open: boolean) => void;
  bumpObjectSolve: () => void;
  /** FIX-05 — drops the failed solve so the same job runs again. */
  retryObjectSolve: (key: string | null) => void;
  /** FIX-04 — Cancel: drop every in-flight and cached cut for the draft. */
  discardObjectSolves: () => void;
  notice: string | null;
  /** Open layer id whose source parameters are expanded (mobile details). */
  openEditor: (photoKey: string | null) => void;
  closeEditor: () => void;
  selectLayer: (id: string | null) => void;
  setPreviewMode: (mode: MaskPreviewMode) => void;
  setBrushMode: (mode: MaskBrushMode) => void;
  setBrush: (patch: { size?: number; feather?: number; flow?: number }) => void;
  setEyedropper: (on: boolean) => void;
  setPhotoTool: (tool: MaskPhotoTool) => void;
  setNotice: (notice: string | null) => void;
  createLayer: (type: MaskSourceType, photoKey: string | null) => void;
  addSource: (type: MaskSourceType, mode?: MaskSourceMode) => void;
  removeSource: (sourceIndex: number) => void;
  addColorSample: (color: MaskLayerColorSample) => void;
  removeColorSample: (index: number) => void;
  setColorParams: (patch: { tolerance?: number; softness?: number; space?: MaskColorSpace }) => void;
  setLuminance: (patch: { min?: number; max?: number; softness?: number }) => void;
  applyLuminancePreset: (preset: LuminancePreset) => void;
  beginBrushStroke: (point: MaskPoint) => void;
  extendBrushStroke: (points: MaskPoint[]) => void;
  endBrushStroke: () => void;
  clearStrokes: () => void;
  undoStroke: () => void;
  /** Object Selection — the rectangle the user dragged, in source NIS. */
  setObjectRect: (rect: MaskObjectRect) => void;
  /** Object Selection — one finished ± hint stroke (committed once, solved once). */
  addObjectHintStroke: (which: 'foreground' | 'background', stroke: MaskBrushStroke) => void;
  /** Pops the last hint of the armed class (or the last foreground hint). */
  undoObjectHint: (which?: 'foreground' | 'background') => void;
  clearObjectHints: () => void;
  setObjectParams: (patch: {
    edgeSensitivity?: number;
    iterations?: number;
    components?: number;
  }) => void;
  /** Semantic — add or drop one category (at least one always stays on). */
  toggleSemanticClass: (id: MaskSemanticClass) => void;
  /** Semantic — whole-source Confidence / Edge softness. */
  setSemanticParams: (patch: { confidence?: number; softness?: number }) => void;
  /** Semantic — a category's own threshold (Advanced). */
  setSemanticClassSetting: (id: MaskSemanticClass, patch: { confidence?: number; softness?: number }) => void;
  resetSemanticClassSetting: (id: MaskSemanticClass) => void;
  /** Semantic — re-run a failed scene analysis. */
  retrySemanticSolve: () => void;
  /** Semantic — Cancel drops the class maps like the object cuts. */
  discardSemanticSolves: () => void;
  setAdjustment: (key: MaskLayerAdjustmentKey, value: number | null) => void;
  setFeather: (value: number) => void;
  setOpacity: (value: number) => void;
  setInverted: (value: boolean) => void;
  setEnabled: (value: boolean) => void;
  renameLayer: (id: string, name: string) => void;
  duplicateLayer: (id: string) => void;
  deleteLayer: (id: string) => void;
  moveLayer: (id: string, direction: -1 | 1) => void;
  selectPhoto: (photoKey: string | null) => void;
}

const SOURCE_NAMES: Record<MaskSourceType, string> = {
  subject: 'Subject',
  background: 'Background',
  object: 'Object',
  color: 'Color range',
  luminance: 'Luminance',
  brush: 'Brush',
  semantic: 'Semantic',
  'linear-gradient': 'Linear gradient',
  'radial-gradient': 'Radial gradient',
};

const emptyLayer = (type: MaskSourceType, photoKey: string | null, index: number): MaskLayer => {
  const source = defaultSource(type);
  return {
    id: nextId('layer'),
    name: `${SOURCE_NAMES[type]} ${index + 1}`,
    sourceImageId: photoKey ?? '',
    sources: source ? [source] : [],
    enabled: true,
    inverted: false,
    feather: 0,
    opacity: 1,
    adjustment: {},
    revision: 1,
    adjustmentRevision: 1,
  };
};

/**
 * Shared mutation. FIX-02: the revision that is bumped depends on what the edit
 * can change — selection geometry bumps `revision` (alpha compiler), colour and
 * opacity bump `adjustmentRevision` (renderer plan only). A slider therefore
 * never invalidates a compiled alpha buffer.
 */
type LayerRevisionKind = 'alpha' | 'adjustment' | 'none';
function patchLayerIn(
  state: ReturnType<typeof useEditorStore.getState>['maskLayers'],
  id: string,
  patch: (layer: MaskLayer) => MaskLayer,
  kind: LayerRevisionKind = 'alpha',
) {
  return {
    ...state,
    enabled: true,
    layers: state.layers.map((layer) => {
      if (layer.id !== id) return layer;
      const next = patch(layer);
      if (kind === 'none') return next;
      if (kind === 'adjustment') return { ...next, adjustmentRevision: layer.adjustmentRevision + 1 };
      return { ...next, revision: layer.revision + 1 };
    }),
  };
}

export const useMaskLayerUiStore = create<MaskLayerUiState>((set, get) => {
  const state = () => useEditorStore.getState().maskLayers;
  const commit = (next: ReturnType<typeof state>, commitHistory = false) => {
    useEditorStore.getState().setMaskLayers(next, commitHistory);
  };
  const selected = (): MaskLayer | null => {
    const id = get().selectedLayerId;
    return id ? state().layers.find((layer) => layer.id === id) ?? null : null;
  };
  const patchSelected = (patch: (layer: MaskLayer) => MaskLayer, kind: LayerRevisionKind = 'alpha') => {
    const layer = selected();
    if (!layer) return;
    commit(patchLayerIn(state(), layer.id, patch, kind));
  };
  const patchSource = (index: number, patch: (source: MaskLayerSource) => MaskLayerSource) => {
    patchSelected((layer) => ({
      ...layer,
      sources: layer.sources.map((source, i) => (i === index ? patch(source) : source)),
    }));
  };
  /** Index of the source the brush tools write to: the active brush, else a new add-brush. */
  const brushTargetIndex = (layer: MaskLayer, mode: MaskBrushMode): number => {
    const index = layer.sources.findIndex((source) => source.type === 'brush' && source.mode === mode);
    return index;
  };
  return {
    editing: false,
    selectedLayerId: null,
    previewMode: 'off',
    brushMode: 'add',
    brushSize: 0.08,
    brushFeather: 0.5,
    brushFlow: 1,
    eyedropper: false,
    photoTool: 'brush',
    stage: 'manager',
    advancedOpen: false,
    sourceIndex: 0,
    objectSolveVersion: 0,
    detailsOpen: false,
    notice: null,

    setDetailsOpen: (open) => set({ detailsOpen: open }),
    setSourceIndex: (index) => set({ sourceIndex: Math.max(0, Math.round(index)) }),
    setStage: (stage) =>
      set({
        stage,
        // A stage change is not a tool change: never carry a paint tool into the
        // manager or the adjustment screen.
        ...(stage === 'refine' ? {} : { photoTool: 'brush' as MaskPhotoTool, eyedropper: false }),
      }),
    setAdvancedOpen: (open) => set({ advancedOpen: open }),
    bumpObjectSolve: () => set((store) => ({ objectSolveVersion: store.objectSolveVersion + 1 })),
    retryObjectSolve: (key) => {
      if (key) invalidateObjectCoverage(key);
      set({ notice: null });
    },
    discardObjectSolves: () => {
      invalidateAllObjectCoverage();
      cancelObjectSolve();
      resetMaskLayerRuntimeCache();
    },

    openEditor: () => {
      const editor = useEditorStore.getState();
      editor.beginMaskLayerSession();
      const layers = editor.maskLayers.layers;
      // FIX-05 — a restored workspace session or recipe can carry Subject /
      // Background sources whose matte was dropped with the previous photo.
      // Reuse the matte cache; only a photo with none runs the model, once.
      if (
        layers.some((layer) =>
          layer.sources.some(
            (source) =>
              source.type === 'subject' ||
              source.type === 'background' ||
              // HF-04.3 — Foreground prefers the subject matte, so a restored
              // semantic layer needs it in memory too.
              (source.type === 'semantic' && source.classes.includes('foreground')),
          ),
        )
      ) {
        void ensureSubjectMatteForRestoredLayers();
      }
      set({
        editing: true,
        selectedLayerId: get().selectedLayerId && layers.some((layer) => layer.id === get().selectedLayerId)
          ? get().selectedLayerId
          : (layers[0]?.id ?? null),
        previewMode: layers.length > 0 ? 'overlay' : 'off',
        detailsOpen: false,
        advancedOpen: false,
        // FIX-03: with nothing to manage yet the session opens on the manager;
        // with existing layers it also opens on the manager, which is the only
        // place a mask can be created or chosen.
        stage: 'manager',
        notice: null,
        // A new session always starts on the brush: the previous session's
        // Object tool must not follow the pointer into a different layer.
        photoTool: 'brush',
      });
    },
    closeEditor: () =>
      set({
        editing: false,
        eyedropper: false,
        previewMode: 'off',
        detailsOpen: false,
        advancedOpen: false,
        stage: 'manager',
        notice: null,
        photoTool: 'brush',
      }),
    selectLayer: (id) =>
      set((store) => ({
        selectedLayerId: id,
        sourceIndex: 0,
        previewMode: id && store.previewMode === 'off' ? 'overlay' : store.previewMode,
      })),
    setPreviewMode: (mode) => set({ previewMode: mode }),
    setBrushMode: (mode) => set({ brushMode: mode, eyedropper: false }),
    setBrush: (patch) =>
      set((store) => ({
        brushSize: patch.size === undefined ? store.brushSize : Math.min(0.6, Math.max(0.004, patch.size)),
        brushFeather: patch.feather === undefined ? store.brushFeather : clamp01(patch.feather),
        brushFlow: patch.flow === undefined ? store.brushFlow : clamp01(patch.flow),
      })),
    setEyedropper: (on) => set({ eyedropper: on }),
    setPhotoTool: (tool) => set({ photoTool: tool, eyedropper: false }),
    setNotice: (notice) => set({ notice }),

    createLayer: (type, photoKey) => {
      const current = state();
      if (current.layers.length >= MAX_MASK_LAYERS) {
        set({ notice: `Local masks are limited to ${MAX_MASK_LAYERS} layers.` });
        return;
      }
      const layer = emptyLayer(type, photoKey, current.layers.length);
      commit({ ...current, enabled: true, layers: [...current.layers, layer] });
      set({
        selectedLayerId: layer.id,
        previewMode: 'overlay',
        // FIX-03: creating a mask is the entry into refinement — the list is no
        // longer the useful screen the moment the box is drawn.
        stage: 'refine',
        photoTool: type === 'object' ? 'object-rect' : 'brush',
        notice:
          type === 'brush'
            ? 'Paint on the photo to add to this mask.'
            : type === 'object'
              ? 'Drag a rectangle around the object on the photo.'
              : type === 'semantic'
                ? 'Pick what should be selected — the scene labels are computed on this device.'
                : null,
      });
    },

    addSource: (type, mode = 'add') => {
      const layer = selected();
      if (!layer) return;
      if (layer.sources.length >= MAX_SOURCES_PER_LAYER) {
        set({ notice: `A mask layer is limited to ${MAX_SOURCES_PER_LAYER} sources.` });
        return;
      }
      const source = defaultSource(type, mode);
      if (!source) return;
      patchSelected((current) => ({ ...current, sources: [...current.sources, source] }));
      set({
        previewMode: get().previewMode === 'off' ? 'overlay' : get().previewMode,
        stage: 'refine',
        photoTool:
          type === 'object'
            ? 'object-rect'
            : type === 'brush'
              ? 'brush'
              : get().photoTool,
        notice:
          type === 'color'
            ? 'Arm Pick colours, then tap the photo to sample.'
            : type === 'brush'
              ? `Paint with ${mode === 'subtract' ? 'Remove' : 'Add'} to refine this mask.`
              : type === 'object'
                ? 'Drag a rectangle around the object on the photo.'
                : null,
      });
    },

    removeSource: (index) => {
      const layer = selected();
      if (!layer || layer.sources.length <= 1) return;
      patchSelected((current) => ({ ...current, sources: current.sources.filter((_, i) => i !== index) }));
      set({ sourceIndex: Math.max(0, Math.min(get().sourceIndex, layer.sources.length - 2)) });
    },

    addColorSample: (color) => {
      const layer = selected();
      if (!layer) return;
      const index = layer.sources.findIndex((source) => source.type === 'color');
      if (index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'color') return source;
        const samples = [...source.samples, color].slice(-MAX_COLOR_SAMPLES);
        return { ...source, samples };
      });
    },

    removeColorSample: (sampleIndex) => {
      const layer = selected();
      if (!layer) return;
      const index = layer.sources.findIndex((source) => source.type === 'color');
      if (index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'color') return source;
        const samples = source.samples.filter((_, i) => i !== sampleIndex);
        return samples.length > 0 ? { ...source, samples } : source;
      });
    },

    setColorParams: (patch) => {
      const layer = selected();
      if (!layer) return;
      const index = layer.sources.findIndex((source) => source.type === 'color');
      if (index < 0) return;
      patchSource(index, (source) =>
        source.type === 'color'
          ? {
              ...source,
              ...(patch.tolerance === undefined ? {} : { tolerance: clamp01(patch.tolerance) }),
              ...(patch.softness === undefined ? {} : { softness: clamp01(patch.softness) }),
              ...(patch.space === undefined ? {} : { space: patch.space }),
            }
          : source,
      );
    },

    setLuminance: (patch) => {
      const layer = selected();
      if (!layer) return;
      const index = layer.sources.findIndex((source) => source.type === 'luminance');
      if (index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'luminance') return source;
        const min = patch.min === undefined ? source.min : clamp01(patch.min);
        const max = patch.max === undefined ? source.max : clamp01(patch.max);
        return {
          ...source,
          min: Math.min(min, max),
          max: Math.max(min, max),
          ...(patch.softness === undefined ? {} : { softness: clamp01(patch.softness) }),
        };
      });
    },

    applyLuminancePreset: (preset) => {
      const layer = selected();
      if (!layer) return;
      const index = layer.sources.findIndex((source) => source.type === 'luminance');
      if (index < 0) return;
      const values = LUMINANCE_PRESETS[preset];
      patchSource(index, (source) =>
        source.type === 'luminance' ? { ...source, ...values } : source,
      );
    },

    beginBrushStroke: (point) => {
      const layer = selected();
      if (!layer) return;
      const mode = get().brushMode;
      const stroke: MaskBrushStroke = {
        points: [point],
        size: get().brushSize,
        feather: get().brushFeather,
        flow: get().brushFlow,
      };
      const index = brushTargetIndex(layer, mode);
      if (index < 0) {
        const source: MaskLayerSource = { type: 'brush', mode, strokes: [stroke] };
        commit(
          patchLayerIn(state(), layer.id, (current) => {
            const sources =
              current.sources.length >= MAX_SOURCES_PER_LAYER
                ? current.sources
                : [...current.sources, source];
            // A subtract stroke with no base is a no-op; say so instead of
            // painting over an empty mask.
            return { ...current, sources };
          }),
        );
        if (layer.sources.length >= MAX_SOURCES_PER_LAYER) {
          set({ notice: `A mask layer is limited to ${MAX_SOURCES_PER_LAYER} sources.` });
        }
        return;
      }
      patchSource(index, (source) =>
        source.type === 'brush'
          ? { ...source, strokes: [...source.strokes, stroke].slice(-MAX_LAYER_STROKES) }
          : source,
      );
    },

    extendBrushStroke: (points) => {
      const layer = selected();
      if (!layer) return;
      const mode = get().brushMode;
      const index = brushTargetIndex(layer, mode);
      if (index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'brush' || source.strokes.length === 0) return source;
        const strokes = source.strokes.map((stroke, i) => {
          if (i !== source.strokes.length - 1) return stroke;
          const merged = [...stroke.points, ...points].slice(-MAX_LAYER_STROKE_POINTS);
          return { ...stroke, points: merged };
        });
        return { ...source, strokes };
      });
    },

    endBrushStroke: () => {
      // The stroke is already in the draft; nothing to finalize beyond the
      // revision bump that every extend already performed.
      set({ eyedropper: false });
    },

    clearStrokes: () => {
      const layer = selected();
      if (!layer) return;
      patchSelected((current) => ({
        ...current,
        sources: current.sources.map((source) =>
          source.type === 'brush' ? { ...source, strokes: [] } : source,
        ),
      }));
    },

    undoStroke: () => {
      const layer = selected();
      if (!layer) return;
      patchSelected((current) => {
        let removed = false;
        const sources = [...current.sources];
        for (let index = sources.length - 1; index >= 0 && !removed; index--) {
          const source = sources[index];
          if (source.type !== 'brush' || source.strokes.length === 0) continue;
          sources[index] = { ...source, strokes: source.strokes.slice(0, -1) };
          removed = true;
        }
        return { ...current, sources };
      });
    },

    // -----------------------------------------------------------------------
    // Object Selection (HF-04.2)
    // -----------------------------------------------------------------------

    setObjectRect: (rect) => {
      const layer = selected();
      const index = layer ? objectSourceIndex(layer) : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) =>
        source.type === 'object' ? { ...source, rect: { ...rect } } : source,
      );
      set({ notice: null });
    },

    addObjectHintStroke: (which, stroke) => {
      const layer = selected();
      const index = layer ? objectSourceIndex(layer) : -1;
      if (!layer || index < 0) return;
      const key = which === 'foreground' ? 'foregroundStrokes' : 'backgroundStrokes';
      const opposite = which === 'foreground' ? 'backgroundStrokes' : 'foregroundStrokes';
      patchSource(index, (source) => {
        if (source.type !== 'object') return source;
        // A hint the user just repainted the other way round replaces the one it
        // covers: keeping both would pin the cell to the older meaning.
        const kept = source[opposite].filter((existing) => !strokesOverlap(existing, stroke));
        const list = [...source[key], stroke].slice(-MAX_OBJECT_HINT_STROKES);
        return {
          ...source,
          [key]: list,
          [opposite]: kept,
        };
      });
      set({ notice: null });
    },

    undoObjectHint: (which) => {
      const layer = selected();
      const index = layer ? objectSourceIndex(layer) : -1;
      if (!layer || index < 0) return;
      const tool = get().photoTool;
      const target =
        which ?? (tool === 'object-background' ? 'background' : 'foreground');
      const key = target === 'foreground' ? 'foregroundStrokes' : 'backgroundStrokes';
      patchSource(index, (source) =>
        source.type === 'object' ? { ...source, [key]: source[key].slice(0, -1) } : source,
      );
    },

    clearObjectHints: () => {
      const layer = selected();
      const index = layer ? objectSourceIndex(layer) : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) =>
        source.type === 'object'
          ? { ...source, foregroundStrokes: [], backgroundStrokes: [] }
          : source,
      );
    },

    setObjectParams: (patch) => {
      const layer = selected();
      const index = layer ? objectSourceIndex(layer) : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'object') return source;
        return {
          ...source,
          ...(patch.edgeSensitivity === undefined
            ? {}
            : { edgeSensitivity: clamp01(patch.edgeSensitivity) }),
          ...(patch.iterations === undefined
            ? {}
            : { iterations: Math.min(5, Math.max(1, Math.round(patch.iterations))) }),
          ...(patch.components === undefined
            ? {}
            : { components: Math.min(8, Math.max(1, Math.round(patch.components))) }),
        };
      });
    },

    // -----------------------------------------------------------------------
    // Semantic Segmentation (HF-04.3)
    // -----------------------------------------------------------------------

    toggleSemanticClass: (id) => {
      const layer = selected();
      const index = layer ? layer.sources.findIndex((source) => source.type === 'semantic') : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'semantic') return source;
        const active = source.classes.includes(id);
        if (active && source.classes.length <= 1) {
          get().setNotice('Keep at least one category selected.');
          return source;
        }
        const classes = active
          ? source.classes.filter((entry) => entry !== id)
          : [...source.classes, id].slice(0, MAX_SEMANTIC_CLASSES);
        return { ...source, classes };
      });
      set({ notice: null });
    },

    setSemanticParams: (patch) => {
      const layer = selected();
      const index = layer ? layer.sources.findIndex((source) => source.type === 'semantic') : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) =>
        source.type === 'semantic'
          ? {
              ...source,
              ...(patch.confidence === undefined ? {} : { confidence: clamp01(patch.confidence) }),
              ...(patch.softness === undefined ? {} : { softness: clamp01(patch.softness) }),
            }
          : source,
      );
    },

    setSemanticClassSetting: (id, patch) => {
      const layer = selected();
      const index = layer ? layer.sources.findIndex((source) => source.type === 'semantic') : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) => {
        if (source.type !== 'semantic') return source;
        const existing = source.perClass.find((entry) => entry.id === id);
        const next = {
          id,
          confidence: clamp01(patch.confidence ?? existing?.confidence ?? source.confidence),
          softness: clamp01(patch.softness ?? existing?.softness ?? source.softness),
        };
        const perClass = existing
          ? source.perClass.map((entry) => (entry.id === id ? next : entry))
          : [...source.perClass, next];
        return { ...source, perClass };
      });
    },

    resetSemanticClassSetting: (id) => {
      const layer = selected();
      const index = layer ? layer.sources.findIndex((source) => source.type === 'semantic') : -1;
      if (!layer || index < 0) return;
      patchSource(index, (source) =>
        source.type === 'semantic'
          ? { ...source, perClass: source.perClass.filter((entry) => entry.id !== id) }
          : source,
      );
    },

    retrySemanticSolve: () => {
      // FIX-02: only failed answers are dropped — solved maps for other photos
      // stay cached instead of paying for another forward pass.
      clearFailedSemanticCoverage();
      set({ notice: null });
    },

    discardSemanticSolves: () => {
      invalidateAllSemanticCoverage();
      cancelSemanticSolve();
      resetMaskLayerRuntimeCache();
    },

    setAdjustment: (key, value) => {
      patchSelected((current) => {
        const adjustment = { ...current.adjustment };
        if (value === null || !Number.isFinite(value)) delete adjustment[key];
        else adjustment[key] = value;
        return { ...current, adjustment };
      }, 'adjustment');
    },

    setFeather: (value) => patchSelected((current) => ({ ...current, feather: Math.min(0.08, Math.max(0, value)) })),
    setOpacity: (value) => patchSelected((current) => ({ ...current, opacity: clamp01(value) }), 'adjustment'),
    setInverted: (value) => patchSelected((current) => ({ ...current, inverted: value })),
    setEnabled: (value) => patchSelected((current) => ({ ...current, enabled: value })),

    renameLayer: (id, name) => {
      const trimmed = name.trim().slice(0, 40);
      if (!trimmed) return;
      // The name never reaches a cache; renaming must not invalidate an alpha.
      commit(patchLayerIn(state(), id, (layer) => ({ ...layer, name: trimmed }), 'none'));
    },

    duplicateLayer: (id) => {
      const current = state();
      const source = current.layers.find((layer) => layer.id === id);
      if (!source) return;
      if (current.layers.length >= MAX_MASK_LAYERS) {
        set({ notice: `Local masks are limited to ${MAX_MASK_LAYERS} layers.` });
        return;
      }
      const copy: MaskLayer = {
        ...source,
        id: nextId('layer'),
        name: `${source.name} copy`.slice(0, 40),
        sources: source.sources.map((entry) => ({ ...entry })),
        adjustment: { ...source.adjustment },
        revision: 1,
        adjustmentRevision: 1,
      };
      const index = current.layers.findIndex((layer) => layer.id === id);
      const layers = [...current.layers];
      layers.splice(index + 1, 0, copy);
      commit({ ...current, enabled: true, layers });
      set({ selectedLayerId: copy.id });
    },

    deleteLayer: (id) => {
      const current = state();
      const layers = current.layers.filter((layer) => layer.id !== id);
      commit({ ...current, enabled: layers.length > 0, layers });
      if (get().selectedLayerId === id) {
        set({ selectedLayerId: layers[0]?.id ?? null, previewMode: layers.length ? get().previewMode : 'off' });
      }
    },

    moveLayer: (id, direction) => {
      const current = state();
      const index = current.layers.findIndex((layer) => layer.id === id);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= current.layers.length) return;
      const layers = [...current.layers];
      const [moved] = layers.splice(index, 1);
      layers.splice(target, 0, moved);
      commit({ ...current, layers });
    },

    /** Photo switch: the editor state is reset by setImage; drop the session UI. */
    selectPhoto: () => {
      if (get().editing) {
        useEditorStore.getState().cancelMaskLayerSession();
      }
      set({
        editing: false,
        selectedLayerId: null,
        previewMode: 'off',
        eyedropper: false,
        photoTool: 'brush',
        stage: 'manager',
        advancedOpen: false,
        detailsOpen: false,
        notice: null,
      });
    },
  };
});

/** Keeps the selection valid when undo/redo or a recipe replaces the layers. */
export function startMaskLayerBridge(): void {
  // FIX-04 — an object answer is not a store action: the panel recompiles when
  // the version bumps, so a finished cut appears by itself.
  setObjectSolveListener(() => {
    useMaskLayerUiStore.getState().bumpObjectSolve();
  });
  // HF-04.3 — a semantic answer lands the same way: no layer revision changes,
  // so the shared solve counter is what makes the panel and overlay recompile.
  setSemanticSolveListener(() => {
    useMaskLayerUiStore.getState().bumpObjectSolve();
  });
  useEditorStore.subscribe((state, previous) => {
    // FIX-01/FIX-05 — a photo switch ends the session that belonged to the old
    // photo and abandons any in-flight subject request, so neither can paint
    // onto the new photo. FIX-04: the object worker's queue is dropped with it.
    if (state.image !== previous.image) {
      invalidateSubjectMatteRequests();
      resetMaskLayerRuntimeCache();
      invalidateAllObjectCoverage();
      cancelObjectSolve();
      // FIX-02: abandon in-flight labels, keep solved class maps per photo.
      discardSemanticInFlight();
      cancelSemanticSolve();
      const ui = useMaskLayerUiStore.getState();
      if (ui.editing) ui.closeEditor();
      useMaskLayerUiStore.setState({ selectedLayerId: null });
    }
    if (state.maskLayers === previous.maskLayers) return;
    const ui = useMaskLayerUiStore.getState();
    const layers = state.maskLayers.layers;
    if (layers.length === 0) {
      if (ui.selectedLayerId !== null || ui.previewMode !== 'off') {
        useMaskLayerUiStore.setState({ selectedLayerId: null, previewMode: 'off' });
      }
      return;
    }
    if (!ui.selectedLayerId || !layers.some((layer) => layer.id === ui.selectedLayerId)) {
      useMaskLayerUiStore.setState({ selectedLayerId: layers[0].id });
    }
  });
}

/** Exported for tests: an empty state that still normalizes. */
export function emptyMaskLayers() {
  return emptyMaskLayerState();
}
