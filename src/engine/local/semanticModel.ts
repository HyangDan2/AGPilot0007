/**
 * WO-HF-04.3 — the semantic segmentation model registry.
 *
 * One pinned, same-origin ONNX graph turns a photo into per-pixel scene labels,
 * and this module is the only place that knows which graph, which input size,
 * which preprocessing and which scene classes map to the six editing categories
 * the mask contract exposes.
 *
 * The candidate round is documented here because the licence and the budget
 * decided it (see `docs/uat/hf-04-hybrid-local-masking.md` §HF-04.3):
 *
 *  - **SegFormer-B0 ADE20K** (`nvidia/segformer-b0-finetuned-ade-512-512`,
 *    later B0/B2 exports) is the quality reference, but its weights are under
 *    the *NVIDIA Source Code License for SegFormer* §3.3 — "only may be used or
 *    intended for use non-commercially". That blocks shipping, so it is not
 *    registered as selectable.
 *  - **PP-MobileSeg-Base ADE20K** (PaddleSeg, Apache-2.0) is the shipped model:
 *    24.1 MB fp32, 512×512 RGB input, 150 class logits at 512×512. On the UAT
 *    host one forward pass measured ~0.5 s (single-thread WASM); the mask grid
 *    stays at 384 px and the class maps are resampled from the 512 output.
 *
 * Everything runs in the browser: the graph is served from `public/models/`
 * (excluded from the PWA precache and fetched on first semantic selection), the
 * runtime is the same vendored onnxruntime-web build the subject matte uses, and
 * there is no server call.
 */
import type { MaskSemanticClass } from '../contracts/maskLayers';

export type SemanticModelOutput = 'logits-ade20k';

export interface SemanticModelWeights {
  /** Same-origin path served by the app (resolved against document.baseURI). */
  sameOrigin: string;
  /** Pinned upstream URL, provenance only. */
  url: string;
  bytes: number;
  sha256: string;
  quantization: string;
}

export interface SemanticModelLicense {
  spdx: string;
  /** Where the licence was read from. */
  source: string;
  commercialUse: boolean;
}

export interface SemanticModelSpec {
  id: string;
  label: string;
  /** Square squash input edge. */
  inputSize: number;
  output: SemanticModelOutput;
  /** ImageNet normalization applied after pixel/255. */
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
  /** Number of output classes (ADE20K 150). */
  classCount: number;
  weights: SemanticModelWeights;
  license: SemanticModelLicense;
  runtime: {
    opset: number;
    provider: 'wasm' | 'webgpu';
    /** Measured single-image forward pass, milliseconds. */
    measuredMs: number;
    /** Where that number was measured. */
    measuredOn: string;
    notes: string;
  };
}

/** The model the app loads when the user picks a semantic category. */
export const SEMANTIC_MODEL: SemanticModelSpec = {
  id: 'pp-mobileseg-base-ade20k',
  label: 'PP-MobileSeg-Base ADE20K (Apache-2.0)',
  inputSize: 512,
  output: 'logits-ade20k',
  mean: [0.485, 0.456, 0.406] as const,
  std: [0.229, 0.224, 0.225] as const,
  classCount: 150,
  weights: {
    sameOrigin: 'models/pp-mobileseg-base-ade20k.onnx',
    url: 'https://huggingface.co/srom5/pp-mobileseg-base-ade20k-onnx/resolve/main/pp-mobileseg-base.onnx',
    bytes: 24_139_151,
    sha256: '7ce5e6dd5ca4496bab5b995dc14b6c5218d48f75c0abbb5c90093473614c033f',
    quantization: 'fp32 (opset 17)',
  },
  license: {
    spdx: 'Apache-2.0',
    source:
      'https://github.com/PaddlePaddle/PaddleSeg (release/2.10, configs/pp_mobileseg/pp_mobileseg_base_ade20k_512x512_80k.yml); ONNX export: https://huggingface.co/srom5/pp-mobileseg-base-ade20k-onnx (card licence: apache-2.0)',
    commercialUse: true,
  },
  runtime: {
    opset: 17,
    provider: 'wasm',
    measuredMs: 515,
    measuredOn: 'UAT host, Node 22.14 + onnxruntime-web 1.31.1 WASM, 1 thread, 512×512 input (three runs: 1120 / 638 / 515 ms)',
    notes:
      'One 150-class logits tensor is 157 MB at 512×512; it is reduced to six grid class maps (~3.5 MB) and released before the answer is posted. The worker answers from Cache Storage after the first download.',
  },
};

/**
 * Score groups — the disjoint class sets the scorer compares against each other.
 *
 * They are deliberately *not* the six editing categories: `person` is scored on
 * its own (Skin uses it with a skin-tone gate, Foreground uses it with the
 * vehicles/animals), because two categories that shared the `person` class
 * would each see their own class as the opponent and score ~0.5. Every ADE20K
 * class belongs to at most one score group.
 */
export const SEMANTIC_SCORE_GROUPS = [
  'sky',
  'vegetation',
  'water',
  'building',
  'person',
  'vehicle',
] as const;
export type SemanticScoreGroup = (typeof SEMANTIC_SCORE_GROUPS)[number];

export const SEMANTIC_SCORE_CLASSES: Record<SemanticScoreGroup, readonly number[]> = Object.freeze({
  sky: [2],
  vegetation: [4, 9, 17, 29, 66, 72],
  water: [21, 26, 60, 109, 113, 128],
  building: [0, 1, 25, 48, 61, 84, 140],
  person: [12],
  vehicle: [20, 76, 126],
});

/**
 * Editing category → ADE20K class ids (0-based, the order the model outputs).
 * Names come from the official `objectInfo150.txt` (1-based there, so sky is 3
 * in the file and 2 here). Skin and Foreground are compositions of score groups
 * (`person` × chroma, and the matte or person + vehicle).
 */
export const SEMANTIC_CLASS_GROUPS: Record<
  MaskSemanticClass,
  { label: string; ade20k: readonly number[]; note: string }
> = Object.freeze({
  sky: { label: 'Sky', ade20k: [2], note: 'ADE20K sky' },
  vegetation: {
    label: 'Vegetation',
    ade20k: [4, 9, 17, 29, 66, 72],
    note: 'tree · grass · plant · field · flower · palm',
  },
  water: {
    label: 'Water',
    ade20k: [21, 26, 60, 109, 113, 128],
    note: 'water · sea · river · swimming pool · waterfall · lake',
  },
  building: {
    label: 'Building',
    ade20k: [0, 1, 25, 48, 61, 84, 140],
    note: 'wall · building · house · skyscraper · bridge · tower · pier',
  },
  skin: {
    label: 'Skin',
    ade20k: [12],
    note: 'person ∩ skin-tone chroma (YCbCr), so clothing and foliage stay out',
  },
  foreground: {
    label: 'Foreground',
    ade20k: [12, 20, 76, 126],
    note: 'the subject matte when it is available, otherwise person · car · boat · animal',
  },
});

/** ADE20K class ids of one editing category. */
export function adeClassesFor(category: MaskSemanticClass): readonly number[] {
  return SEMANTIC_CLASS_GROUPS[category].ade20k;
}

/**
 * Class index used by the group scorer to answer "is this cell this category?".
 * A flat lookup (150 entries) keeps the per-pixel loop branch-free enough.
 */
export function classGroupTable(): Uint8Array {
  const table = new Uint8Array(SEMANTIC_MODEL.classCount);
  table.fill(255);
  SEMANTIC_SCORE_GROUPS.forEach((group, groupIndex) => {
    for (const id of SEMANTIC_SCORE_CLASSES[group]) {
      if (id >= table.length) throw new Error(`ADE20K class ${id} is out of range`);
      if (table[id] !== 255) throw new Error(`ADE20K class ${id} appears in two score groups`);
      table[id] = groupIndex;
    }
  });
  return table;
}

/** Same-origin URL of the graph, resolved against the document base. */
export function semanticModelUrl(base?: string): string {
  const root =
    base ??
    (typeof document !== 'undefined' ? document.baseURI : 'http://localhost/');
  return new URL(SEMANTIC_MODEL.weights.sameOrigin, root).href;
}
