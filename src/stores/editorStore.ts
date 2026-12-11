import {SharpeningSettings,normalizeSharpening,DEFAULT_SHARPENING} from '../types/sharpening';
import { ColorMixerSettings, MixerUI, defaultColorMixer, normalizeColorMixer } from '../types/colorMixer';
import { ToneCurves, CurveChannel, CurvePoint, defaultCurves, normalizeCurves, identityPoints } from '../types/curves';
import { getCameraEffects, supportsCameraEffects } from '../films/cameraEffects';
import { CameraSettings, DateStampSettings, OpticalSettings, normalizeCamera } from '../types/camera';
import { RETRO90 } from '../films/retro90';
import { create } from 'zustand';
import { decodeImageFile, type DecodedImage } from '../engine/image/decoder';
import type { DecodedSource } from '../engine/contracts/imageBuffer';
import type { RawDevelopInfo, RawRedevelopDecoded, RawRedeveloper } from '../engine/raw/rawPreview';
import { FilmId, AdjustmentSettings, DEFAULT_ADJUSTMENTS, CustomRecipe } from '../types/film';
import { FILM_PROFILES } from '../films/registry';
import { loadSavedRecipes, persistRecipes, validateRecipeJSON, shouldWriteRecipeV9, shouldWriteRecipeV10, shouldWriteRecipeV11, shouldWriteRecipeV12 } from './recipeStore';
import { IDENTITY_GEOMETRY, normalizeCrop, normalizeGeometry, type CropRect, type GeometryTransform } from '../engine/contracts/geometry';
import {
  EMPTY_GUIDED_UPRIGHT,
  normalizeGuidedUpright,
  sameGuidedUpright,
  type GuidedUprightState,
} from '../engine/contracts/guidedUpright';
import { geometryWithCrop } from '../engine/geometry/guidedUprightPlan';
import { normalizeOpticalTransform } from '../engine/optical/transform';
import type { OpticalTransform } from '../engine/contracts/optical';
import { normalizeLocalAdjustments, type LocalAdjustmentState } from '../engine/contracts/localAdjustments';
import {
  emptyMaskLayerState,
  normalizeMaskLayerState,
  type MaskLayerState,
} from '../engine/contracts/maskLayers';
import { normalizeLensBlur, isNeutralLensBlur, type LensBlurState } from '../engine/contracts/lensBlur';
import { normalizeDevelop, isNeutralDevelop, rawDevelopStateFromInfo, type RawDevelopState } from '../engine/contracts/develop';
import { RECIPE_SCHEMA_V8 } from '../engine/contracts/recipeV8';
import { RECIPE_SCHEMA_V9 } from '../engine/contracts/recipeV9';
import { RECIPE_SCHEMA_V10 } from '../engine/contracts/recipeV10';
import { RECIPE_SCHEMA_V11 } from '../engine/contracts/recipeV11';
import { RECIPE_SCHEMA_V12 } from '../engine/contracts/recipeV12';
import { useMaskUiStore } from './maskUiStore';

import { getMargarinePreset, MARGARINE_PRESETS } from '../presets/margarine';

const RAW_EXTENSIONS = new Set(['.cr2','.cr3','.crw','.nef','.nrw','.arw','.sr2','.srf','.raf','.rw2','.orf','.pef','.iiq','.mos','.3fr','.fff','.mrw','.srw','.x3f','.kdc','.dcr','.dcs','.erf','.mef','.mdc','.raw','.ari','.dng']);
export const RAW_FILE_ACCEPT = '.cr2,.cr3,.nef,.arw,.raf,.orf,.dng,.rw2,.pef,.srw,.x3f';

export function isRawImageFile(file: { name?: string }): boolean {
  const name = file.name ?? '';
  const dot = name.lastIndexOf('.');
  return dot >= 0 && RAW_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

export interface EditorImageLoad {
  image: DecodedImage;
  rawSource: DecodedSource | null;
}

// Q03 bakes WB/exposure into the developed source; the shader guard needs the
// develop state, which only exists inside the lazily loaded RAW module.
const rawDevelopBySource = new WeakMap<DecodedSource, RawDevelopInfo>();

// CP4-07: one latest-wins redeveloper per open RAW. The module stays lazily
// imported so the initial bundle never pulls the RAW decoder.
let rawRedeveloper: { source: DecodedSource; instance: RawRedeveloper } | null = null;
let redeveloperEpoch = 0;

function disposeRedeveloper(): void {
  rawRedeveloper?.instance.dispose();
  rawRedeveloper = null;
}

function commitDevelopPreview(source: DecodedSource, decoded: RawRedevelopDecoded): void {
  if (rawRedeveloper?.source !== source) return;
  const image = useEditorStore.getState().image;
  if (!image || image.previewCanvas === decoded.preview) return;
  // New object identity: Viewport's image effect re-uploads and re-renders.
  useEditorStore.setState({
    image: {
      ...image,
      previewCanvas: decoded.preview,
      previewWidth: decoded.previewWidth,
      previewHeight: decoded.previewHeight,
      originalElement: decoded.preview as unknown as HTMLImageElement,
    },
  });
}

async function ensureRedeveloper(source: DecodedSource | null): Promise<RawRedeveloper | null> {
  if (!source) {
    disposeRedeveloper();
    return null;
  }
  if (rawRedeveloper?.source === source) return rawRedeveloper.instance;
  disposeRedeveloper();
  const epoch = ++redeveloperEpoch;
  let createRawRedeveloper: typeof import('../engine/raw')['createRawRedeveloper'];
  try {
    ({ createRawRedeveloper } = await import('../engine/raw'));
  } catch {
    return null;
  }
  if (epoch !== redeveloperEpoch) return null;
  // Partial module mocks (unit tests) may not provide the factory.
  if (typeof createRawRedeveloper !== 'function') return null;
  const instance = createRawRedeveloper(source, {
    onCommit: (decoded) => commitDevelopPreview(source, decoded),
    onError: (error) => console.error('RAW re-develop failed:', error),
  });
  if (!instance) return null;
  if (epoch !== redeveloperEpoch) {
    instance.dispose();
    return null;
  }
  rawRedeveloper = { source, instance };
  const state = useEditorStore.getState();
  if (state.rawSource === source && state.develop) instance.request(state.develop);
  return instance;
}

function queueRedevelop(develop: RawDevelopState | null): void {
  const source = useEditorStore.getState().rawSource;
  if (!source || !develop) return;
  void ensureRedeveloper(source).then((runner) => {
    if (!runner) return;
    const state = useEditorStore.getState();
    if (state.rawSource === source && state.develop) runner.request(state.develop);
  }).catch(() => undefined);
}

export async function decodeEditorImage(file: File | Blob, signal?: AbortSignal): Promise<EditorImageLoad> {
  const name = (file as File).name || 'photo.jpg';
  if (!isRawImageFile({ name })) return { image: await decodeImageFile(file, name, signal), rawSource: null };
  try {
    const { openRawForEditing, getRawDevelopInfo } = await import('../engine/raw');
    const opened = await openRawForEditing({ data: file, name, type: file.type, size: file.size }, { signal });
    const develop = getRawDevelopInfo(opened.source);
    if (develop) rawDevelopBySource.set(opened.source, develop);
    return { image: opened.image, rawSource: opened.source };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    const code = (error as { code?: string }).code;
    const label = code === 'unsupported-format'
      ? 'Unsupported RAW format'
      : code === 'corrupt-file'
        ? 'Corrupt RAW file'
        : code === 'budget-exceeded'
          ? 'RAW file exceeds the memory budget'
          : 'RAW decode failed';
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * WO-HF-03.1 — guided upright edit transaction.
 *
 * The tool is an editing session: while it is open every change is a draft that
 * the renderer shows but the undo stack does not record. Apply writes the draft
 * as one history entry; Cancel puts back everything the session touched,
 * including the history array and its cursor, so the photo behaves as if the
 * tool had never been opened.
 */
export interface GuidedUprightSessionBaseline {
  guidedUpright: GuidedUprightState;
  optical: OpticalTransform | null;
  geometry: GeometryTransform;
  history: EditorSnapshot[];
  historyIndex: number;
  canUndo: boolean;
  canRedo: boolean;
}

export interface GuidedUprightSession {
  baseline: GuidedUprightSessionBaseline;
}

export interface MaskLayerSession {
  baseline: {
    maskLayers: MaskLayerState;
    history: EditorSnapshot[];
    historyIndex: number;
    canUndo: boolean;
    canRedo: boolean;
  };
}

export interface EditorSnapshot {
  sharpening: SharpeningSettings;
  colorMixer: ColorMixerSettings;
  curves: ToneCurves;
  camera: CameraSettings;
  adjustments: AdjustmentSettings;
  activeFilmId: FilmId;
  activePresetId: string | null;
  geometry: GeometryTransform;
  optical: OpticalTransform | null;
  localAdjustments: LocalAdjustmentState;
  lensBlur: LensBlurState;
  /** WO-HF-04 local mask layers (recipe schema 12). Absent means "none". */
  maskLayers?: MaskLayerState;
  /** Absent on the few literal sources (fresh photo, test fixtures) means "no guides". */
  guidedUpright?: GuidedUprightState;
}

/* Snapshot shape is declared once, above; see EditorSnapshot. */
interface SnapshotSource {
  sharpening: SharpeningSettings;
  colorMixer: ColorMixerSettings;
  curves: ToneCurves;
  camera: CameraSettings;
  adjustments: AdjustmentSettings;
  activeFilmId: FilmId;
  activePresetId: string | null;
  geometry: GeometryTransform;
  optical: OpticalTransform | null;
  localAdjustments: LocalAdjustmentState;
  lensBlur: LensBlurState;
  maskLayers?: MaskLayerState;
  guidedUpright?: GuidedUprightState;
}

function snapshotOf(state: SnapshotSource, overrides: Partial<EditorSnapshot> = {}): EditorSnapshot {
  return {
    sharpening: normalizeSharpening(state.sharpening),
    colorMixer: normalizeColorMixer(state.colorMixer),
    curves: normalizeCurves(state.curves),
    camera: normalizeCamera(state.camera),
    adjustments: { ...state.adjustments },
    activeFilmId: state.activeFilmId,
    activePresetId: state.activePresetId,
    geometry: normalizeGeometry(state.geometry),
    optical: state.optical ? normalizeOpticalTransform(state.optical) : null,
    localAdjustments: normalizeLocalAdjustments(state.localAdjustments),
    lensBlur: normalizeLensBlur(state.lensBlur),
    maskLayers: normalizeMaskLayerState(state.maskLayers),
    guidedUpright: normalizeGuidedUpright(state.guidedUpright),
    ...overrides,
  };
}

function pushSnapshot(
  state: { history: EditorSnapshot[]; historyIndex: number },
  snapshot: EditorSnapshot,
): EditorSnapshot[] | null {
  if (sameSnapshot(snapshot, state.history[state.historyIndex])) return null;
  return [...state.history.slice(0, state.historyIndex + 1), snapshot].slice(-50);
}

function sameSnapshot(a:EditorSnapshot,b:EditorSnapshot|undefined){
  if(!b)return false;
  const values=(s:EditorSnapshot)=>[s.sharpening,s.colorMixer,s.curves,s.camera,s.adjustments,s.activeFilmId,s.activePresetId,s.geometry,s.optical,s.localAdjustments,s.lensBlur,normalizeMaskLayerState(s.maskLayers),s.guidedUpright];
  return JSON.stringify(values(a))===JSON.stringify(values(b));
}

export interface ParameterGroupsPatch {
  film?: { filmId: FilmId; presetId?: string | null };
  adjustments?: AdjustmentSettings;
  curves?: ToneCurves;
  camera?: CameraSettings;
  colorMixer?: ColorMixerSettings;
  sharpening?: SharpeningSettings;
  geometry?: GeometryTransform;
  optical?: OpticalTransform | null;
  localAdjustments?: LocalAdjustmentState;
}

export type AppView = 'home' | 'editor';

interface EditorState extends MixerUI {
  sharpening:SharpeningSettings;
  sharpeningMask:boolean;
  isSharpeningDragging:boolean;
  detailZoomReturn:{zoom:number;pan:{x:number;y:number}}|null;
  setSharpening:(value:SharpeningSettings,commit?:boolean)=>void;
  setSharpeningMask:(value:boolean)=>void;
  toggleDetailZoom:()=>void;
  colorMixer: ColorMixerSettings;
  toggleColorMixer: () => void;
  setMixerUI: (patch: Partial<MixerUI>) => void;
  setColorMixer: (value: ColorMixerSettings, commit?: boolean) => void;
  resetColorMixer: () => void;
  curves: ToneCurves;
  isToneCurveOpen: boolean;
  curveChannel: CurveChannel;
  curvePointIndex: number;
  setCurvePointIndex: (index: number) => void;
  toggleToneCurve: () => void;
  setCurveChannel: (channel: CurveChannel) => void;
  setCurve: (channel: CurveChannel, points: CurvePoint[], commit?: boolean) => void;
  resetCurves: (all?: boolean) => void;
  geometry: GeometryTransform;
  optical: OpticalTransform | null;
  localAdjustments: LocalAdjustmentState;
  /** WO-HF-04: local mask layers, the only local-adjustment state the UI edits. */
  maskLayers: MaskLayerState;
  /** Open mask editing transaction, null when the tool is closed. */
  maskLayerSession: MaskLayerSession | null;
  setMaskLayers: (value: MaskLayerState, commit?: boolean) => void;
  beginMaskLayerSession: () => void;
  commitMaskLayerSession: () => void;
  cancelMaskLayerSession: () => void;
  resetMaskLayers: () => void;
  isCropEditing: boolean;
  guidedUpright: GuidedUprightState;
  /** Open guided-upright editing transaction, null when the tool is closed. */
  guidedUprightSession: GuidedUprightSession | null;
  setGuidedUpright: (patch: Partial<GuidedUprightState>, commit?: boolean) => void;
  /** Opens the transaction and arms the overlay; a no-op when already open. */
  beginGuidedUprightSession: () => void;
  /** Closes the transaction with one history entry carrying guides·matrix·crop. */
  commitGuidedUprightSession: () => void;
  /** Closes the transaction and restores the state (and history) from entry. */
  cancelGuidedUprightSession: () => void;
  /** One history step: guides, warp matrix and valid-region crop together. */
  applyGuidedUpright: (input: {
    state?: GuidedUprightState;
    optical: OpticalTransform | null;
    crop: CropRect | null;
    /** False keeps a live preview out of the undo stack. */
    commit?: boolean;
  }) => void;
  resetGuidedUpright: () => void;
  setCropEditing: (value: boolean) => void;
  setGeometry: (value: GeometryTransform, commit?: boolean) => void;
  setOptical: (value: OpticalTransform | null, commit?: boolean) => void;
  setLocalAdjustments: (value: LocalAdjustmentState, commit?: boolean) => void;
  resetGeometry: () => void;
  resetOptical: () => void;
  resetLocalAdjustments: () => void;
  applyParameterGroups: (patch: ParameterGroupsPatch) => void;
  camera: CameraSettings;
  hasOldSchoolSettings: boolean;
  isCameraEffectsOpen: boolean;
  toggleCameraEffects: () => void;
  isLensBlurOpen: boolean;
  toggleLensBlur: () => void;
  setLensBlurOpen: (open: boolean) => void;
  isFilterSetOpen: boolean;
  openFilterSet: () => void;
  closeFilterSet: () => void;
  applyOldSchool: () => void;
  updateDateStamp: (patch: Partial<DateStampSettings>) => void;
  updateOptics: (patch: Partial<OpticalSettings>) => void;
  resetCamera: () => void;
  currentView: AppView;
  image: DecodedImage | null;
  rawSource: DecodedSource | null;
  /** Develop state of the opened RAW; null for non-RAW images. */
  rawDevelop: RawDevelopInfo | null;
  /** Editable develop state for the RAW panel; null for non-RAW images. */
  develop: RawDevelopState | null;
  setDevelop: (next: RawDevelopState) => void;
  /** Waits for the pending RAW re-develop so preview/export read the latest state. */
  flushDevelop: () => Promise<void>;
  lensBlur: LensBlurState;
  setLensBlur: (patch: Partial<LensBlurState>, commit?: boolean) => void;
  isLensBlurDepthEditing: boolean;
  setLensBlurDepthEditing: (value: boolean) => void;
  activeFilmId: FilmId;
  adjustments: AdjustmentSettings;
  compareMode: 'none' | 'original' | 'split';
  splitPos: number;
  zoom: number;
  pan: { x: number; y: number };
  isExporting: boolean;
  exportProgress: { progress: number; stage: string };
  recipes: CustomRecipe[];
  activePresetId: string | null;
  lastPresetId: string;
  isMargarineOpen: boolean;
  selectMargarine: () => void;
  applyMargarine: (id: string) => void;
  closeMargarine: () => void;
  history: EditorSnapshot[];
  historyIndex: number;

  // Actions
  setView: (view: AppView) => void;
  setImage: (img: DecodedImage, rawSource?: DecodedSource | null) => void;
  setFilm: (filmId: FilmId) => void;
  setAdjustment: <K extends keyof AdjustmentSettings>(key: K, val: number) => void;
  resetAdjustments: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  setCompareMode: (mode: 'none' | 'original' | 'split') => void;
  setSplitPos: (pos: number) => void;
  setZoom: (zoom: number) => void;
  setPan: (pan: { x: number; y: number }) => void;
  setZoomAndPan: (zoom: number, pan: { x: number; y: number }) => void;
  resetZoomPan: () => void;

  // Recipe actions
  loadRecipes: () => Promise<void>;
  saveCurrentAsRecipe: (name: string) => Promise<CustomRecipe>;
  deleteRecipe: (id: string) => Promise<void>;
  renameRecipe: (id: string, newName: string) => Promise<void>;
  duplicateRecipe: (id: string) => Promise<void>;
  applyRecipe: (recipe: CustomRecipe) => void;
  importRecipe: (jsonStr: string) => Promise<CustomRecipe>;
}

export const useEditorStore = create<EditorState>((set, get) => ({
  sharpening:{...DEFAULT_SHARPENING},sharpeningMask:false,isSharpeningDragging:false,detailZoomReturn:null,
  setSharpeningMask:sharpeningMask=>set({sharpeningMask,isColorMixerOpen:false,isToneCurveOpen:false,isCameraEffectsOpen:false,isLensBlurOpen:false,mixerTool:'none',mixerVisualize:false}),
  toggleDetailZoom:()=>{const s=get();if(s.detailZoomReturn){set({...s.detailZoomReturn,detailZoomReturn:null});}else{set({detailZoomReturn:{zoom:s.zoom,pan:s.pan}});}},
  setSharpening:(value,commit=true)=>{
    const state=get(),sharpening=normalizeSharpening(value),adjustments={...state.adjustments,sharpness:0};
    if(!commit){set({sharpening,adjustments,isSharpeningDragging:true});return;}
    set({isSharpeningDragging:false});
    const snapshot=snapshotOf(state,{sharpening,adjustments});
    const history=pushSnapshot(state,snapshot);
    if(!history)return;
    set({sharpening,adjustments,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  colorMixer: defaultColorMixer(),
  isColorMixerOpen: false,
  isCropEditing: false,
  mixerTab: 'mixer', mixerView: 'color', mixerAxis: 'hue', mixerColor: 'red', mixerPointId: null,
  mixerTool: 'none', mixerVisualize: false, mixerMessage: '',
  setMixerUI: patch => set(patch),
  toggleColorMixer: () => set({detailZoomReturn:null,sharpeningMask:false,isColorMixerOpen:!get().isColorMixerOpen,isToneCurveOpen:false,isCameraEffectsOpen:false,isLensBlurOpen:false,mixerTool:'none',mixerVisualize:false,mixerMessage:''}),
  setColorMixer: (value, commit=true) => {
    const state=get(), colorMixer=normalizeColorMixer(value);
    if(!commit){set({colorMixer});return;}
    const snapshot=snapshotOf(state,{colorMixer});
    const history=pushSnapshot(state,snapshot);
    if(!history)return;
    set({colorMixer,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  resetColorMixer: () => {get().setColorMixer(defaultColorMixer());set({mixerPointId:null,mixerVisualize:false,mixerTool:'none'});},
  curves: defaultCurves(),
  isToneCurveOpen: false,
  curveChannel: 'white',
  curvePointIndex: 0,
  setCurvePointIndex: index => set({curvePointIndex: Math.max(0,Math.min(15,Math.floor(index)))}),
  toggleToneCurve: () => set({detailZoomReturn:null,sharpeningMask:false,isToneCurveOpen: !get().isToneCurveOpen, isCameraEffectsOpen: false, isColorMixerOpen:false,isLensBlurOpen:false,mixerTool:'none',mixerVisualize:false}),
  setCurveChannel: curveChannel => set({curveChannel,curvePointIndex:0}),
  setCurve: (channel, points, commit = true) => {
    const state = get();
    const curves = normalizeCurves({...state.curves, [channel]: points});
    if (!commit) { set({curves}); return; }
    const snapshot = snapshotOf(state,{curves});
    const history = pushSnapshot(state, snapshot);
    if (!history) return;
    set({curves, history, historyIndex: history.length-1, canUndo: history.length>1, canRedo:false});
  },
  resetCurves: (all = false) => {
    if (all) set({curves: defaultCurves()});
    get().setCurve(get().curveChannel, identityPoints());
  },
  camera: normalizeCamera(),
  geometry: IDENTITY_GEOMETRY,
  optical: null,
  guidedUpright: { ...EMPTY_GUIDED_UPRIGHT, guides: [] },
  guidedUprightSession: null,
  localAdjustments: normalizeLocalAdjustments(undefined),
  maskLayers: emptyMaskLayerState(),
  maskLayerSession: null,
  hasOldSchoolSettings: false,
  isCameraEffectsOpen: false,
  toggleCameraEffects: () => { if (supportsCameraEffects(get().activeFilmId)) set({ detailZoomReturn:null,sharpeningMask:false,isCameraEffectsOpen: !get().isCameraEffectsOpen, isToneCurveOpen: false, isColorMixerOpen:false,isLensBlurOpen:false,mixerTool:'none',mixerVisualize:false }); },
  isLensBlurOpen: false,
  toggleLensBlur: () => set({ detailZoomReturn:null,sharpeningMask:false,isLensBlurOpen:!get().isLensBlurOpen,isColorMixerOpen:false,isToneCurveOpen:false,isCameraEffectsOpen:false,mixerTool:'none',mixerVisualize:false }),
  setLensBlurOpen: (open) => set(open ? { detailZoomReturn:null,sharpeningMask:false,isLensBlurOpen:true,isColorMixerOpen:false,isToneCurveOpen:false,isCameraEffectsOpen:false,mixerTool:'none',mixerVisualize:false } : { isLensBlurOpen: false }),
  isFilterSetOpen: false,
  currentView: 'home',
  image: null,
  rawSource: null,
  rawDevelop: null,
  develop: null,
  lensBlur: normalizeLensBlur({}),
  isLensBlurDepthEditing: false,
  activeFilmId: 'FS-001',
  adjustments: { ...DEFAULT_ADJUSTMENTS },
  compareMode: 'none',
  splitPos: 0.5,
  zoom: 1.0,
  pan: { x: 0, y: 0 },
  isExporting: false,
  exportProgress: { progress: 0, stage: '' },
  recipes: [],
  activePresetId: null,
  lastPresetId: MARGARINE_PRESETS[0].id,
  isMargarineOpen: false,
  history: [snapshotOf({
    sharpening:{...DEFAULT_SHARPENING}, colorMixer:defaultColorMixer(), curves: defaultCurves(), camera: normalizeCamera(), adjustments: { ...DEFAULT_ADJUSTMENTS }, activeFilmId: 'FS-001', activePresetId: null,
    geometry: IDENTITY_GEOMETRY, optical: null, localAdjustments: normalizeLocalAdjustments(undefined), lensBlur: normalizeLensBlur({}), maskLayers: emptyMaskLayerState(),
  })],
  historyIndex: 0,
  canUndo: false,
  canRedo: false,

  selectMargarine: () => {
    if (get().activePresetId) set({ isMargarineOpen: true });
    else get().applyMargarine(get().lastPresetId);
  },
  closeMargarine: () => set({ isMargarineOpen: false }),
  applyMargarine: (id) => {
    const preset = getMargarinePreset(id);
    if (!preset) return;
    const snapshot = snapshotOf(get(),{adjustments:{...preset.adjustments},activeFilmId:preset.baseFilmId,activePresetId:id});
    const history = [...get().history.slice(0, get().historyIndex + 1), snapshot].slice(-50);
    set({ isCameraEffectsOpen: false,mixerTool:'none',mixerVisualize:false, ...snapshot, lastPresetId: id, history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false });
  },
  openFilterSet: () => set({ isFilterSetOpen: true, isMargarineOpen: false }),
  closeFilterSet: () => set({ isFilterSetOpen: false }),
  applyOldSchool: () => {
    const snapshot = snapshotOf(get(), {
      activeFilmId: 'FS-010',
      activePresetId: null,
      adjustments: { ...DEFAULT_ADJUSTMENTS, ...RETRO90.defaultAdjustments },
      camera: get().hasOldSchoolSettings ? normalizeCamera(get().camera) : normalizeCamera({ ...get().camera, optics: { glow: 12, halation: 8, softness: 8, quality: 'standard' } }),
    });
    const history = [...get().history.slice(0,get().historyIndex+1),snapshot].slice(-50);
    set({ ...snapshot, hasOldSchoolSettings: true, isCameraEffectsOpen: false,mixerTool:'none',mixerVisualize:false, isFilterSetOpen: false, history, historyIndex: history.length-1, canUndo: history.length>1, canRedo: false });
  },
  updateDateStamp: (patch) => {
    const state = get();
    if (!getCameraEffects(state.activeFilmId).includes('dateStamp')) return;
    const camera = normalizeCamera({ ...state.camera, dateStamp: { ...state.camera.dateStamp, ...patch } });
    if (JSON.stringify(camera) === JSON.stringify(state.camera)) return;
    const snapshot = snapshotOf(state,{camera});
    const history = [...state.history.slice(0,state.historyIndex+1),snapshot].slice(-50);
    set({ camera, history, historyIndex: history.length-1, canUndo: history.length>1, canRedo: false });
  },
  updateOptics: (patch) => {
    const state = get();
    if (!getCameraEffects(state.activeFilmId).some(effect => effect !== 'dateStamp')) return;
    const camera = normalizeCamera({ ...state.camera, optics: { ...state.camera.optics, ...patch } });
    if (JSON.stringify(camera) === JSON.stringify(state.camera)) return;
    const snapshot = snapshotOf(state,{camera});
    const history = [...state.history.slice(0,state.historyIndex+1),snapshot].slice(-50);
    set({ camera, history, historyIndex: history.length-1, canUndo: history.length>1, canRedo: false });
  },
  resetCamera: () => {
    const state=get();
    if (!supportsCameraEffects(state.activeFilmId)) return;
    const snapshot=snapshotOf(state,{camera:normalizeCamera()});
    const history=[...state.history.slice(0,state.historyIndex+1),snapshot].slice(-50);
    set({...snapshot,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  setCropEditing: (value) => set({ isCropEditing: value }),
  setGuidedUpright: (patch, commit = false) => {
    const state = get();
    const guidedUpright = normalizeGuidedUpright({ ...state.guidedUpright, ...patch });
    // Inside a session every change is a draft: the single history entry is
    // written by commitGuidedUprightSession, never by a drag or a toggle.
    if (!commit || state.guidedUprightSession) { set({ guidedUpright }); return; }
    if (sameGuidedUpright(guidedUpright, state.guidedUpright)) { set({ guidedUpright }); return; }
    const history = pushSnapshot(state, snapshotOf(state, { guidedUpright }));
    if (!history) { set({ guidedUpright }); return; }
    set({ guidedUpright, history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false });
  },
  beginGuidedUprightSession: () => {
    const state = get();
    if (state.guidedUprightSession) {
      if (!state.guidedUpright.active) set({ guidedUpright: { ...state.guidedUpright, active: true } });
      return;
    }
    set({
      guidedUprightSession: {
        baseline: {
          guidedUpright: state.guidedUpright,
          optical: state.optical,
          geometry: state.geometry,
          history: state.history,
          historyIndex: state.historyIndex,
          canUndo: state.canUndo,
          canRedo: state.canRedo,
        },
      },
      guidedUpright: { ...state.guidedUpright, active: true },
    });
  },
  commitGuidedUprightSession: () => {
    const state = get();
    const session = state.guidedUprightSession;
    const guidedUpright = normalizeGuidedUpright({ ...state.guidedUpright, active: false });
    if (!session) {
      set({ guidedUpright });
      return;
    }
    const baseline = session.baseline;
    const snapshot = snapshotOf(state, {
      guidedUpright,
      optical: state.optical,
      geometry: state.geometry,
    });
    // A session that changed nothing must not add an empty undo step.
    if (sameSnapshot(snapshot, baseline.history[baseline.historyIndex])) {
      set({
        guidedUpright,
        guidedUprightSession: null,
        history: baseline.history,
        historyIndex: baseline.historyIndex,
        canUndo: baseline.canUndo,
        canRedo: baseline.canRedo,
      });
      return;
    }
    const history = [
      ...baseline.history.slice(0, baseline.historyIndex + 1),
      snapshot,
    ].slice(-50);
    set({
      guidedUpright,
      guidedUprightSession: null,
      history,
      historyIndex: history.length - 1,
      canUndo: history.length > 1,
      canRedo: false,
    });
  },
  cancelGuidedUprightSession: () => {
    const state = get();
    const session = state.guidedUprightSession;
    if (!session) {
      set({ guidedUpright: normalizeGuidedUpright({ ...state.guidedUpright, active: false }) });
      return;
    }
    const baseline = session.baseline;
    set({
      guidedUpright: baseline.guidedUpright,
      optical: baseline.optical,
      geometry: baseline.geometry,
      history: baseline.history,
      historyIndex: baseline.historyIndex,
      canUndo: baseline.canUndo,
      canRedo: baseline.canRedo,
      guidedUprightSession: null,
    });
  },
  applyGuidedUpright: (input) => {
    const state = get();
    const guidedUpright = normalizeGuidedUpright(input.state ?? state.guidedUpright);
    const optical = input.optical ? normalizeOpticalTransform(input.optical) : null;
    const geometry = geometryWithCrop(state.geometry, input.crop ? normalizeCrop(input.crop) : null);
    if (input.commit === false || state.guidedUprightSession) {
      set({ guidedUpright, optical, geometry });
      return;
    }
    const history = pushSnapshot(state, snapshotOf(state, { guidedUpright, optical, geometry }));
    if (!history) {
      set({ guidedUpright, optical, geometry });
      return;
    }
    set({ guidedUpright, optical, geometry, history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false });
  },
  resetGuidedUpright: () => {
    const state = get();
    const guidedUpright = normalizeGuidedUpright({
      ...EMPTY_GUIDED_UPRIGHT,
      mode: state.guidedUpright.mode,
      constrainCrop: state.guidedUpright.constrainCrop,
      keepAspect: state.guidedUpright.keepAspect,
      active: state.guidedUpright.active,
    });
    const geometry = geometryWithCrop(state.geometry, null);
    // Reset inside a session clears the draft only; Apply still decides whether
    // there is a history entry to write.
    if (state.guidedUprightSession) {
      set({ guidedUpright, optical: null, geometry });
      return;
    }
    const history = pushSnapshot(state, snapshotOf(state, { guidedUpright, optical: null, geometry }));
    if (!history) {
      set({ guidedUpright, optical: null, geometry });
      return;
    }
    set({ guidedUpright, optical: null, geometry, history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false });
  },
  setGeometry: (value, commit = true) => {
    const state=get(), geometry=normalizeGeometry(value);
    if(!commit){set({geometry});return;}
    const history=pushSnapshot(state,snapshotOf(state,{geometry}));
    if(!history)return;
    set({geometry,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  setOptical: (value, commit = true) => {
    const state=get(), optical=value?normalizeOpticalTransform(value):null;
    if(!commit){set({optical});return;}
    const history=pushSnapshot(state,snapshotOf(state,{optical}));
    if(!history)return;
    set({optical,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  setLocalAdjustments: (value, commit = true) => {
    const state=get(), localAdjustments=normalizeLocalAdjustments(value);
    if(!commit){set({localAdjustments});return;}
    const history=pushSnapshot(state,snapshotOf(state,{localAdjustments}));
    if(!history)return;
    set({localAdjustments,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  resetGeometry: () => get().setGeometry(IDENTITY_GEOMETRY),
  resetOptical: () => get().setOptical(null),
  resetLocalAdjustments: () => get().setLocalAdjustments(normalizeLocalAdjustments(undefined)),
  setMaskLayers: (value, commit = true) => {
    const state = get();
    const maskLayers = normalizeMaskLayerState(value);
    // Inside a session every edit is a draft: Apply writes the one history entry.
    if (!commit || state.maskLayerSession) { set({ maskLayers }); return; }
    const history = pushSnapshot(state, snapshotOf(state, { maskLayers }));
    if (!history) { set({ maskLayers }); return; }
    set({ maskLayers, history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false });
  },
  beginMaskLayerSession: () => {
    const state = get();
    if (state.maskLayerSession) return;
    set({
      maskLayerSession: {
        baseline: {
          maskLayers: state.maskLayers,
          history: state.history,
          historyIndex: state.historyIndex,
          canUndo: state.canUndo,
          canRedo: state.canRedo,
        },
      },
    });
  },
  commitMaskLayerSession: () => {
    const state = get();
    const session = state.maskLayerSession;
    if (!session) return;
    const baseline = session.baseline;
    const snapshot = snapshotOf(state, { maskLayers: state.maskLayers });
    // A session that changed nothing must not add an empty undo step.
    if (sameSnapshot(snapshot, baseline.history[baseline.historyIndex])) {
      set({
        maskLayerSession: null,
        history: baseline.history,
        historyIndex: baseline.historyIndex,
        canUndo: baseline.canUndo,
        canRedo: baseline.canRedo,
      });
      return;
    }
    const history = [...baseline.history.slice(0, baseline.historyIndex + 1), snapshot].slice(-50);
    set({
      maskLayerSession: null,
      history,
      historyIndex: history.length - 1,
      canUndo: history.length > 1,
      canRedo: false,
    });
  },
  cancelMaskLayerSession: () => {
    const state = get();
    const session = state.maskLayerSession;
    if (!session) return;
    const baseline = session.baseline;
    // Entering the tool left nothing behind: state and history both roll back.
    set({
      maskLayers: baseline.maskLayers,
      maskLayerSession: null,
      history: baseline.history,
      historyIndex: baseline.historyIndex,
      canUndo: baseline.canUndo,
      canRedo: baseline.canRedo,
    });
  },
  resetMaskLayers: () => get().setMaskLayers(emptyMaskLayerState()),
  setDevelop: (next) => {
    const develop = normalizeDevelop(next);
    set({ develop });
    queueRedevelop(develop);
  },
  flushDevelop: async () => {
    const runner = rawRedeveloper;
    if (!runner) return;
    try {
      await runner.instance.flush();
    } catch {
      // The runner reports decode failures through onError.
    }
  },
  setLensBlur: (patch, commit = true) => {
    const state = get();
    const lensBlur = normalizeLensBlur({ ...state.lensBlur, ...patch });
    if (!commit) { set({ lensBlur }); return; }
    const history = pushSnapshot(state, snapshotOf(state, { lensBlur }));
    if (!history) return;
    set({ lensBlur, history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false });
  },
  setLensBlurDepthEditing: (value) => set({ isLensBlurDepthEditing: value }),
  applyParameterGroups: (patch) => {
    const state=get();
    const filmPatch = patch.film && Object.hasOwn(FILM_PROFILES, patch.film.filmId) ? patch.film : undefined;
    const filmId = filmPatch ? filmPatch.filmId : state.activeFilmId;
    const presetId = filmPatch ? (filmPatch.presetId ?? null) : state.activePresetId;
    const next = {
      activeFilmId: filmId,
      activePresetId: presetId && getMargarinePreset(presetId)?.baseFilmId === filmId ? presetId : null,
      adjustments: patch.adjustments ? { ...patch.adjustments } : { ...state.adjustments },
      curves: patch.curves ? normalizeCurves(patch.curves) : normalizeCurves(state.curves),
      camera: patch.camera ? normalizeCamera(patch.camera) : normalizeCamera(state.camera),
      colorMixer: patch.colorMixer ? normalizeColorMixer(patch.colorMixer) : normalizeColorMixer(state.colorMixer),
      sharpening: patch.sharpening ? normalizeSharpening(patch.sharpening) : normalizeSharpening(state.sharpening),
      geometry: patch.geometry ? normalizeGeometry(patch.geometry) : normalizeGeometry(state.geometry),
      optical: patch.optical !== undefined ? (patch.optical ? normalizeOpticalTransform(patch.optical) : null) : (state.optical ? normalizeOpticalTransform(state.optical) : null),
      localAdjustments: patch.localAdjustments ? normalizeLocalAdjustments(patch.localAdjustments) : normalizeLocalAdjustments(state.localAdjustments),
    };
    const history=pushSnapshot(state,snapshotOf(state,next));
    if(!history)return;
    set({...next,history,historyIndex:history.length-1,canUndo:history.length>1,canRedo:false});
  },
  setView: (view) => set({ currentView: view }),

  setImage: (img, rawSource = null) => {
    const prevImg = get().image;
    if (prevImg && prevImg.sourceUrl && prevImg.sourceUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(prevImg.sourceUrl);
      } catch {
        // ignore revoke error
      }
    }
    const state = get();
    const camera = normalizeCamera(state.camera.dateStamp.source === 'exif' ? {
      ...state.camera, dateStamp: { ...state.camera.dateStamp, date: img.captureDate || '', enabled: state.camera.dateStamp.enabled && !!img.captureDate }
    } : state.camera);
    const geometry = IDENTITY_GEOMETRY;
    const optical: OpticalTransform | null = null;
    const localAdjustments = normalizeLocalAdjustments(undefined);
    const maskLayers = emptyMaskLayerState();
    // A new photo starts with no guides: they describe the previous frame.
    const guidedUpright = normalizeGuidedUpright({
      ...EMPTY_GUIDED_UPRIGHT,
      mode: state.guidedUpright.mode,
      constrainCrop: state.guidedUpright.constrainCrop,
      keepAspect: state.guidedUpright.keepAspect,
    });
    const snapshot = snapshotOf(state,{camera,geometry,optical,localAdjustments,lensBlur:normalizeLensBlur({}),maskLayers,guidedUpright});
    set({
      isCameraEffectsOpen: false, mixerTool:'none', mixerVisualize:false,
      camera, geometry, optical, localAdjustments, guidedUpright, maskLayers,
      history: [snapshot], historyIndex: 0, canUndo: false, canRedo: false,
      isColorMixerOpen:false,mixerPointId:null,
      isCropEditing:false,
      guidedUprightSession: null,
      maskLayerSession: null,
      sharpeningMask:false,isSharpeningDragging:false,detailZoomReturn:null,
      image: img,
      rawSource,
      rawDevelop: rawSource ? rawDevelopBySource.get(rawSource) ?? null : null,
      develop: rawSource ? rawDevelopStateFromInfo(rawDevelopBySource.get(rawSource) ?? null) : null,
      lensBlur: normalizeLensBlur({}),
      isLensBlurDepthEditing: false,
      currentView: 'editor',
      zoom: 1.0,
      pan: { x: 0, y: 0 },
    });
    // WO-HF-01.3: the subject matte follows the photo even when the lens panel
    // is not mounted (collapsed sidebar, closed mobile sheet), so a mask can
    // never be applied to the next photo.
    useMaskUiStore.getState().activateMattePhoto(img.workspaceKey ?? img.sourceUrl ?? null);
    disposeRedeveloper();
    if (rawSource) void ensureRedeveloper(rawSource).catch(() => undefined);
  },

  setFilm: (filmId) => {
    const profile = FILM_PROFILES[filmId];
    if (!profile) return;
    const current = get().adjustments;
    // Apply film-specific default grain if user hasn't explicitly customized
    const newAdjustments: AdjustmentSettings = {
      ...current,
      grain: profile.grain.amount,
      filmStrength: 100,
    };

    const newHistory = get().history.slice(0, get().historyIndex + 1);
    const camera = normalizeCamera(get().camera);
    newHistory.push(snapshotOf(get(),{camera,adjustments:newAdjustments,activeFilmId:filmId,activePresetId:null}));

    set({
      camera,
      isCameraEffectsOpen: false, mixerTool:'none', mixerVisualize:false,
      activeFilmId: filmId,
      activePresetId: null,
      adjustments: newAdjustments,
      history: newHistory,
      historyIndex: newHistory.length - 1,
      canUndo: newHistory.length > 1,
      canRedo: false,
    });
  },

  setAdjustment: (key, val) => {
    const current = get().adjustments;
    if (current[key] === val) return;

    const updated = { ...current, [key]: val };
    if(key==='sharpness')set({sharpening:normalizeSharpening(undefined,val)});
    const newHistory = get().history.slice(0, get().historyIndex + 1);
    newHistory.push(snapshotOf(get(),{adjustments:updated}));

    // Limit history stack to 50
    if (newHistory.length > 50) newHistory.shift();

    set({
      adjustments: updated,
      history: newHistory,
      historyIndex: newHistory.length - 1,
      canUndo: newHistory.length > 1,
      canRedo: false,
    });
  },

  resetAdjustments: () => {
    const film = FILM_PROFILES[get().activeFilmId];
    const resetValues: AdjustmentSettings = getMargarinePreset(get().activePresetId)?.adjustments || {
      ...DEFAULT_ADJUSTMENTS,
      grain: film ? film.grain.amount : 0,
      ...(get().activeFilmId === 'FS-010' ? RETRO90.defaultAdjustments : {}),
    };
    const newHistory = get().history.slice(0, get().historyIndex + 1);
    const camera = normalizeCamera({ ...get().camera, optics: get().activeFilmId === 'FS-010' ? { glow: 12, halation: 8, softness: 8, quality: 'standard' } : get().camera.optics });
    newHistory.push(snapshotOf(get(),{sharpening:{...DEFAULT_SHARPENING}, colorMixer:defaultColorMixer(), curves: defaultCurves(), camera, adjustments:{...resetValues}}));

    set({
      camera,
      sharpening:{...DEFAULT_SHARPENING},sharpeningMask:false,
      colorMixer:defaultColorMixer(), mixerPointId:null, mixerTool:'none', mixerVisualize:false,
      curves: defaultCurves(),
      adjustments: resetValues,
      history: newHistory,
      historyIndex: newHistory.length - 1,
      canUndo: newHistory.length > 1,
      canRedo: false,
    });
  },

  undo: () => {
    // An open editing session owns history until Apply or Cancel.
    if (get().guidedUprightSession || get().maskLayerSession) return;
    const { historyIndex, history } = get();
    if (historyIndex > 0) {
      const newIndex = historyIndex - 1;
      set({
        historyIndex: newIndex,
        isCameraEffectsOpen: false,sharpeningMask:false, mixerTool:'none', mixerVisualize:false,
        ...history[newIndex],
        ...(history[newIndex].activePresetId ? { lastPresetId: history[newIndex].activePresetId! } : {}),
        adjustments: { ...history[newIndex].adjustments },
        canUndo: newIndex > 0,
        canRedo: true,
      });
    }
  },

  redo: () => {
    if (get().guidedUprightSession || get().maskLayerSession) return;
    const { historyIndex, history } = get();
    if (historyIndex < history.length - 1) {
      const newIndex = historyIndex + 1;
      set({
        historyIndex: newIndex,
        isCameraEffectsOpen: false,sharpeningMask:false, mixerTool:'none', mixerVisualize:false,
        ...history[newIndex],
        ...(history[newIndex].activePresetId ? { lastPresetId: history[newIndex].activePresetId! } : {}),
        adjustments: { ...history[newIndex].adjustments },
        canUndo: true,
        canRedo: newIndex < history.length - 1,
      });
    }
  },

  setCompareMode: (mode) => set({ compareMode: mode }),
  setSplitPos: (pos) => set({ splitPos: Math.min(1.0, Math.max(0.0, pos)) }),
  setZoom: (zoom) => set({ zoom: Math.min(8.0, Math.max(1.0, zoom)) }),
  setPan: (pan) => set({ pan }),
  setZoomAndPan: (zoom, pan) => set({ zoom: Math.min(8.0, Math.max(1.0, zoom)), pan }),
  resetZoomPan: () => set({ zoom: 1.0, pan: { x: 0, y: 0 } }),

  loadRecipes: async () => {
    const recipes = await loadSavedRecipes();
    set({ recipes });
  },

  saveCurrentAsRecipe: async (name: string) => {
    const state = get();
    const writeV12 = shouldWriteRecipeV12(state);
    const writeV11 = writeV12 || shouldWriteRecipeV11(state);
    const writeV10 = shouldWriteRecipeV10(state);
    const writeV9 = writeV10 || shouldWriteRecipeV9(state);
    const optical = state.optical ? normalizeOpticalTransform(state.optical) : null;
    const localAdjustments = normalizeLocalAdjustments(state.localAdjustments);
    const lensBlur = normalizeLensBlur(state.lensBlur);
    const develop = state.develop ? normalizeDevelop(state.develop) : null;
    const newRecipe: CustomRecipe = {
      id: `rcp-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      name: name.trim() || 'Untitled Recipe',
      baseFilmId: state.activeFilmId,
      ...(state.activePresetId ? { presetId: state.activePresetId, presetVersion: getMargarinePreset(state.activePresetId)?.version } : {}),
      profileVersion: FILM_PROFILES[state.activeFilmId]?.version || '1.0.0',
      adjustments: { ...state.adjustments },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      schemaVersion: writeV12 ? RECIPE_SCHEMA_V12 : writeV11 ? RECIPE_SCHEMA_V11 : writeV10 ? RECIPE_SCHEMA_V10 : writeV9 ? RECIPE_SCHEMA_V9 : RECIPE_SCHEMA_V8,
      geometry: normalizeGeometry(state.geometry),
      ...(writeV9 && optical ? { optical } : {}),
      ...(writeV9 && localAdjustments.groups.length > 0 ? { localAdjustments } : {}),
      ...(writeV10 && !isNeutralLensBlur(lensBlur) ? { lensBlur } : {}),
      ...(writeV10 && develop && !isNeutralDevelop(develop) ? { develop } : {}),
      ...(writeV11 ? { guidedUpright: normalizeGuidedUpright(state.guidedUpright) } : {}),
      ...(writeV12 ? { maskLayers: normalizeMaskLayerState(state.maskLayers) } : {}),
      sharpening:normalizeSharpening(state.sharpening),
      colorMixer:normalizeColorMixer(state.colorMixer),
      curves: normalizeCurves(state.curves),
      camera: normalizeCamera(state.camera),
    };

    const updated = [newRecipe, ...state.recipes];
    set({ recipes: updated });
    await persistRecipes(updated);
    return newRecipe;
  },

  deleteRecipe: async (id: string) => {
    const updated = get().recipes.filter((r) => r.id !== id);
    set({ recipes: updated });
    await persistRecipes(updated);
  },

  renameRecipe: async (id: string, newName: string) => {
    const updated = get().recipes.map((r) =>
      r.id === id ? { ...r, name: newName.trim(), updatedAt: Date.now() } : r
    );
    set({ recipes: updated });
    await persistRecipes(updated);
  },

  duplicateRecipe: async (id: string) => {
    const target = get().recipes.find((r) => r.id === id);
    if (!target) return;
    const duplicated: CustomRecipe = {
      ...target,
      id: `rcp-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      name: `${target.name} (Copy)`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const updated = [duplicated, ...get().recipes];
    set({ recipes: updated });
    await persistRecipes(updated);
  },

  applyRecipe: (recipe: CustomRecipe) => {
    const state=get();
    const geometry=normalizeGeometry(recipe.geometry);
    const optical=recipe.optical?normalizeOpticalTransform(recipe.optical):null;
    const guidedUpright=normalizeGuidedUpright(recipe.guidedUpright);
    const localAdjustments=normalizeLocalAdjustments(recipe.localAdjustments);
    const maskLayers=normalizeMaskLayerState(recipe.maskLayers);
    const lensBlur=normalizeLensBlur(recipe.lensBlur ?? {});
    const develop=recipe.develop && state.rawDevelop ? normalizeDevelop(recipe.develop) : null;
    const snapshot = snapshotOf(state,{
      sharpening:normalizeSharpening(recipe.sharpening,recipe.adjustments.sharpness),
      colorMixer:normalizeColorMixer(recipe.colorMixer),
      curves:normalizeCurves(recipe.curves),
      camera:normalizeCamera(recipe.camera),
      activeFilmId:recipe.baseFilmId,
      activePresetId:getMargarinePreset(recipe.presetId)?.id||null,
      adjustments:{...recipe.adjustments},
      geometry,
      optical,
      guidedUpright,
      localAdjustments,
      maskLayers,
      lensBlur,
    });
    const history = [...state.history.slice(0, state.historyIndex + 1), snapshot].slice(-50);
    set({ sharpening:snapshot.sharpening,sharpeningMask:false,isSharpeningDragging:false,detailZoomReturn:null,colorMixer:snapshot.colorMixer,mixerPointId:null,mixerTool:'none',mixerVisualize:false, curves: snapshot.curves, camera: snapshot.camera, isCameraEffectsOpen: false, ...(recipe.baseFilmId === 'FS-010' ? { hasOldSchoolSettings: true } : {}), history, historyIndex: history.length - 1, canUndo: history.length > 1, canRedo: false,
      activeFilmId: recipe.baseFilmId,
      activePresetId: getMargarinePreset(recipe.presetId)?.id || null,
      ...(recipe.presetId && getMargarinePreset(recipe.presetId) ? { lastPresetId: recipe.presetId } : {}),
      adjustments: { ...recipe.adjustments },
      geometry,
      optical,
      guidedUpright,
      localAdjustments,
      maskLayers,
      lensBlur,
      ...(develop ? { develop } : {}),
    });
    // Opening a v10 recipe must re-develop the RAW, not just reflect the panel.
    if (develop) queueRedevelop(develop);
  },

  importRecipe: async (jsonStr: string) => {
    const validated = validateRecipeJSON(jsonStr);
    if (get().recipes.some(recipe => recipe.id === validated.id)) {
      validated.id = `rcp-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
    }
    const updated = [validated, ...get().recipes];
    set({ recipes: updated });
    await persistRecipes(updated);
    return validated;
  },
}));

const canonicalLocal = (value: unknown): string => {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) sorted[key] = sort(source[key]);
      return sorted;
    }
    return input;
  };
  return JSON.stringify(sort(value));
};

const sameLocalAdjustments = (a: LocalAdjustmentState, b: LocalAdjustmentState): boolean =>
  canonicalLocal(a) === canonicalLocal(b);

let maskBridgeStarted = false;

/**
 * Mirrors maskUiStore edits into editorStore without history churn, and pushes
 * editorStore changes (undo/recipe/applyParameterGroups) back into the mask UI.
 * Panel edits commit after a short idle debounce; discrete group/mask actions
 * and overlay drag ends commit immediately.
 */
export function startMaskBridge(): void {
  if (maskBridgeStarted) return;
  maskBridgeStarted = true;
  let syncingFromEditor = false;
  let commitTimer: ReturnType<typeof setTimeout> | null = null;
  const commit = () => {
    if (commitTimer) { clearTimeout(commitTimer); commitTimer = null; }
    useEditorStore.getState().setLocalAdjustments(useMaskUiStore.getState().local, true);
  };
  useMaskUiStore.subscribe((state, prev) => {
    if (state.local === prev.local || syncingFromEditor) return;
    const editor = useEditorStore.getState();
    if (!sameLocalAdjustments(editor.localAdjustments, state.local)) {
      editor.setLocalAdjustments(state.local, false);
    }
    const discrete =
      state.local.enabled !== prev.local.enabled ||
      state.local.groups.length !== prev.local.groups.length ||
      state.selectedGroupId !== prev.selectedGroupId ||
      state.selectedMaskId !== prev.selectedMaskId;
    if (discrete) {
      commit();
      return;
    }
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, 400);
  });
  useEditorStore.subscribe((state, prev) => {
    if (state.localAdjustments === prev.localAdjustments) return;
    if (sameLocalAdjustments(useMaskUiStore.getState().local, state.localAdjustments)) return;
    syncingFromEditor = true;
    useMaskUiStore.getState().setLocal(state.localAdjustments);
    syncingFromEditor = false;
  });
}
