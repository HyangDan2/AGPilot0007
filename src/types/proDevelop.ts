export interface ColorWheelSettings {
  hue: number;        // 0..360
  saturation: number; // 0..100
  luminance: number;  // -100..100
}

export interface ColorGradingSettings {
  shadows: ColorWheelSettings;
  midtones: ColorWheelSettings;
  highlights: ColorWheelSettings;
  blending: number; // 0..100, default 50
  balance: number;  // -100..100, default 0
}

export interface PresenceSettings {
  vibrance: number; // -100..100, default 0
  texture: number;  // -100..100, default 0
  clarity: number;  // -100..100, default 0
  dehaze: number;   // -100..100, default 0
}

export interface DenoiseSettings {
  luminance: number; // 0..100, default 0
  color: number;     // 0..100, default 0
  defringe: number;  // 0..100, default 0
}

export interface PostCropVignetteSettings {
  amount: number;    // -100..100, default 0
  midpoint: number;  // 0..100, default 50
  roundness: number; // -100..100, default 0
  feather: number;   // 0..100, default 50
}

export interface ProDevelopSettings {
  presence: PresenceSettings;
  colorGrading: ColorGradingSettings;
  denoise: DenoiseSettings;
  postCropVignette: PostCropVignetteSettings;
}

export type PartialProDevelopInput = {
  presence?: Partial<PresenceSettings> | null;
  colorGrading?: {
    shadows?: Partial<ColorWheelSettings> | null;
    midtones?: Partial<ColorWheelSettings> | null;
    highlights?: Partial<ColorWheelSettings> | null;
    blending?: number;
    balance?: number;
  } | null;
  denoise?: Partial<DenoiseSettings> | null;
  postCropVignette?: Partial<PostCropVignetteSettings> | null;
} | null;

const defaultWheel = (): ColorWheelSettings => ({
  hue: 0,
  saturation: 0,
  luminance: 0,
});

export const DEFAULT_PRO_DEVELOP: ProDevelopSettings = {
  presence: {
    vibrance: 0,
    texture: 0,
    clarity: 0,
    dehaze: 0,
  },
  colorGrading: {
    shadows: defaultWheel(),
    midtones: defaultWheel(),
    highlights: defaultWheel(),
    blending: 50,
    balance: 0,
  },
  denoise: {
    luminance: 0,
    color: 0,
    defringe: 0,
  },
  postCropVignette: {
    amount: 0,
    midpoint: 50,
    roundness: 0,
    feather: 50,
  },
};

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function normalizeWheel(wheel?: Partial<ColorWheelSettings> | null): ColorWheelSettings {
  return {
    hue: clampFinite(wheel?.hue, 0, 0, 360),
    saturation: clampFinite(wheel?.saturation, 0, 0, 100),
    luminance: clampFinite(wheel?.luminance, 0, -100, 100),
  };
}

export function normalizeProDevelop(input?: PartialProDevelopInput): ProDevelopSettings {
  const presence = input?.presence;
  const grading = input?.colorGrading;
  const denoise = input?.denoise;
  const vignette = input?.postCropVignette;

  return {
    presence: {
      vibrance: clampFinite(presence?.vibrance, 0, -100, 100),
      texture: clampFinite(presence?.texture, 0, -100, 100),
      clarity: clampFinite(presence?.clarity, 0, -100, 100),
      dehaze: clampFinite(presence?.dehaze, 0, -100, 100),
    },
    colorGrading: {
      shadows: normalizeWheel(grading?.shadows),
      midtones: normalizeWheel(grading?.midtones),
      highlights: normalizeWheel(grading?.highlights),
      blending: clampFinite(grading?.blending, 50, 0, 100),
      balance: clampFinite(grading?.balance, 0, -100, 100),
    },
    denoise: {
      luminance: clampFinite(denoise?.luminance, 0, 0, 100),
      color: clampFinite(denoise?.color, 0, 0, 100),
      defringe: clampFinite(denoise?.defringe, 0, 0, 100),
    },
    postCropVignette: {
      amount: clampFinite(vignette?.amount, 0, -100, 100),
      midpoint: clampFinite(vignette?.midpoint, 50, 0, 100),
      roundness: clampFinite(vignette?.roundness, 0, -100, 100),
      feather: clampFinite(vignette?.feather, 50, 0, 100),
    },
  };
}

function isNeutralWheel(w: ColorWheelSettings): boolean {
  return w.saturation === 0 && w.luminance === 0;
}

export function isNeutralColorGrading(g: ColorGradingSettings): boolean {
  return (
    isNeutralWheel(g.shadows) &&
    isNeutralWheel(g.midtones) &&
    isNeutralWheel(g.highlights)
  );
}

export function isNeutralProDevelop(s: ProDevelopSettings): boolean {
  return (
    s.presence.vibrance === 0 &&
    s.presence.texture === 0 &&
    s.presence.clarity === 0 &&
    s.presence.dehaze === 0 &&
    isNeutralColorGrading(s.colorGrading) &&
    s.denoise.luminance === 0 &&
    s.denoise.color === 0 &&
    s.denoise.defringe === 0 &&
    s.postCropVignette.amount === 0
  );
}

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value as Record<string, unknown>;
}

function assertOptionalRange(value: unknown, min: number, max: number, label: string): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${label}`);
  }
}

function validateWheel(value: unknown, label: string): void {
  if (value === undefined) return;
  const w = assertPlainObject(value, label);
  assertOptionalRange(w.hue, 0, 360, `${label}.hue`);
  assertOptionalRange(w.saturation, 0, 100, `${label}.saturation`);
  assertOptionalRange(w.luminance, -100, 100, `${label}.luminance`);
}

export function validateProDevelop(input: unknown): void {
  const root = assertPlainObject(input, 'proDevelop');

  if (root.presence !== undefined) {
    const p = assertPlainObject(root.presence, 'proDevelop.presence');
    assertOptionalRange(p.vibrance, -100, 100, 'proDevelop.presence.vibrance');
    assertOptionalRange(p.texture, -100, 100, 'proDevelop.presence.texture');
    assertOptionalRange(p.clarity, -100, 100, 'proDevelop.presence.clarity');
    assertOptionalRange(p.dehaze, -100, 100, 'proDevelop.presence.dehaze');
  }

  if (root.colorGrading !== undefined) {
    const cg = assertPlainObject(root.colorGrading, 'proDevelop.colorGrading');
    validateWheel(cg.shadows, 'proDevelop.colorGrading.shadows');
    validateWheel(cg.midtones, 'proDevelop.colorGrading.midtones');
    validateWheel(cg.highlights, 'proDevelop.colorGrading.highlights');
    assertOptionalRange(cg.blending, 0, 100, 'proDevelop.colorGrading.blending');
    assertOptionalRange(cg.balance, -100, 100, 'proDevelop.colorGrading.balance');
  }

  if (root.denoise !== undefined) {
    const d = assertPlainObject(root.denoise, 'proDevelop.denoise');
    assertOptionalRange(d.luminance, 0, 100, 'proDevelop.denoise.luminance');
    assertOptionalRange(d.color, 0, 100, 'proDevelop.denoise.color');
    assertOptionalRange(d.defringe, 0, 100, 'proDevelop.denoise.defringe');
  }

  if (root.postCropVignette !== undefined) {
    const v = assertPlainObject(root.postCropVignette, 'proDevelop.postCropVignette');
    assertOptionalRange(v.amount, -100, 100, 'proDevelop.postCropVignette.amount');
    assertOptionalRange(v.midpoint, 0, 100, 'proDevelop.postCropVignette.midpoint');
    assertOptionalRange(v.roundness, -100, 100, 'proDevelop.postCropVignette.roundness');
    assertOptionalRange(v.feather, 0, 100, 'proDevelop.postCropVignette.feather');
  }
}
