import { create } from 'zustand';
import {
  ColorWheelSettings,
  DEFAULT_PRO_DEVELOP,
  DenoiseSettings,
  PartialProDevelopInput,
  PostCropVignetteSettings,
  PresenceSettings,
  ProDevelopSettings,
  normalizeProDevelop,
} from '../types/proDevelop';

export type ColorWheelZone = 'shadows' | 'midtones' | 'highlights';
export type ProDevelopSection =
  | 'presence'
  | 'colorGrading'
  | 'denoise'
  | 'postCropVignette';

export interface ProDevelopState {
  settings: ProDevelopSettings;
  setPresence: (key: keyof PresenceSettings, value: number) => void;
  setColorWheel: (zone: ColorWheelZone, patch: Partial<ColorWheelSettings>) => void;
  setGradingMix: (patch: { blending?: number; balance?: number }) => void;
  setDenoise: (key: keyof DenoiseSettings, value: number) => void;
  setPostCropVignette: (key: keyof PostCropVignetteSettings, value: number) => void;
  setAll: (input: PartialProDevelopInput) => void;
  resetSection: (section: ProDevelopSection) => void;
  resetAll: () => void;
}

export const useProDevelopStore = create<ProDevelopState>((set) => ({
  settings: normalizeProDevelop(DEFAULT_PRO_DEVELOP),

  setPresence: (key, value) =>
    set((state) => ({
      settings: normalizeProDevelop({
        ...state.settings,
        presence: {
          ...state.settings.presence,
          [key]: value,
        },
      }),
    })),

  setColorWheel: (zone, patch) =>
    set((state) => {
      const current = state.settings.colorGrading[zone];
      return {
        settings: normalizeProDevelop({
          ...state.settings,
          colorGrading: {
            ...state.settings.colorGrading,
            [zone]: {
              hue: patch.hue !== undefined ? patch.hue : current.hue,
              saturation:
                patch.saturation !== undefined ? patch.saturation : current.saturation,
              luminance:
                patch.luminance !== undefined ? patch.luminance : current.luminance,
            },
          },
        }),
      };
    }),

  setGradingMix: (patch) =>
    set((state) => ({
      settings: normalizeProDevelop({
        ...state.settings,
        colorGrading: {
          ...state.settings.colorGrading,
          ...(patch.blending !== undefined ? { blending: patch.blending } : {}),
          ...(patch.balance !== undefined ? { balance: patch.balance } : {}),
        },
      }),
    })),

  setDenoise: (key, value) =>
    set((state) => ({
      settings: normalizeProDevelop({
        ...state.settings,
        denoise: {
          ...state.settings.denoise,
          [key]: value,
        },
      }),
    })),

  setPostCropVignette: (key, value) =>
    set((state) => ({
      settings: normalizeProDevelop({
        ...state.settings,
        postCropVignette: {
          ...state.settings.postCropVignette,
          [key]: value,
        },
      }),
    })),

  setAll: (input) =>
    set({
      settings: normalizeProDevelop(input),
    }),

  resetSection: (section) =>
    set((state) => ({
      settings: normalizeProDevelop({
        ...state.settings,
        [section]: DEFAULT_PRO_DEVELOP[section],
      }),
    })),

  resetAll: () =>
    set({
      settings: normalizeProDevelop(DEFAULT_PRO_DEVELOP),
    }),
}));
