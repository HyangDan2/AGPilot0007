import { beforeEach, describe, expect, it } from 'vitest';
import { useProDevelopStore } from '../src/stores/proDevelopStore';
import {
  DEFAULT_PRO_DEVELOP,
  isNeutralProDevelop,
} from '../src/types/proDevelop';

describe('useProDevelopStore', () => {
  beforeEach(() => {
    useProDevelopStore.getState().resetAll();
  });

  it('initializes with neutral DEFAULT_PRO_DEVELOP settings', () => {
    const { settings } = useProDevelopStore.getState();
    expect(settings).toEqual(DEFAULT_PRO_DEVELOP);
    expect(isNeutralProDevelop(settings)).toBe(true);
  });

  it('updates and clamps Presence settings', () => {
    const store = useProDevelopStore.getState();
    store.setPresence('vibrance', 42);
    store.setPresence('texture', -150);
    store.setPresence('clarity', 250);
    store.setPresence('dehaze', Number.NaN);

    const { settings } = useProDevelopStore.getState();
    expect(settings.presence).toEqual({
      vibrance: 42,
      texture: -100,
      clarity: 100,
      dehaze: 0,
    });
    expect(isNeutralProDevelop(settings)).toBe(false);
  });

  it('updates 3-way Color Wheels partially and clamps values', () => {
    const store = useProDevelopStore.getState();
    store.setColorWheel('shadows', { hue: 210, saturation: 35 });
    store.setColorWheel('shadows', { luminance: -25 });
    store.setColorWheel('midtones', { hue: 450, saturation: 120, luminance: 200 });
    store.setColorWheel('highlights', { hue: -10, saturation: -5, luminance: -200 });

    const { colorGrading } = useProDevelopStore.getState().settings;
    expect(colorGrading.shadows).toEqual({
      hue: 210,
      saturation: 35,
      luminance: -25,
    });
    expect(colorGrading.midtones).toEqual({
      hue: 360,
      saturation: 100,
      luminance: 100,
    });
    expect(colorGrading.highlights).toEqual({
      hue: 0,
      saturation: 0,
      luminance: -100,
    });
    expect(isNeutralProDevelop(useProDevelopStore.getState().settings)).toBe(false);
  });

  it('updates Color Grading blending and balance independently with clamping', () => {
    const store = useProDevelopStore.getState();
    store.setGradingMix({ blending: 80 });
    expect(useProDevelopStore.getState().settings.colorGrading.blending).toBe(80);
    expect(useProDevelopStore.getState().settings.colorGrading.balance).toBe(0);

    store.setGradingMix({ balance: -45 });
    expect(useProDevelopStore.getState().settings.colorGrading.blending).toBe(80);
    expect(useProDevelopStore.getState().settings.colorGrading.balance).toBe(-45);

    store.setGradingMix({ blending: 150, balance: -200 });
    expect(useProDevelopStore.getState().settings.colorGrading.blending).toBe(100);
    expect(useProDevelopStore.getState().settings.colorGrading.balance).toBe(-100);
  });

  it('updates and clamps Noise & Defringe settings', () => {
    const store = useProDevelopStore.getState();
    store.setDenoise('luminance', 30);
    store.setDenoise('color', 140);
    store.setDenoise('defringe', -15);

    const { settings } = useProDevelopStore.getState();
    expect(settings.denoise).toEqual({
      luminance: 30,
      color: 100,
      defringe: 0,
    });
    expect(isNeutralProDevelop(settings)).toBe(false);
  });

  it('updates and clamps Post-Crop Vignette settings', () => {
    const store = useProDevelopStore.getState();
    store.setPostCropVignette('amount', -60);
    store.setPostCropVignette('midpoint', 130);
    store.setPostCropVignette('roundness', -140);
    store.setPostCropVignette('feather', -20);

    const { settings } = useProDevelopStore.getState();
    expect(settings.postCropVignette).toEqual({
      amount: -60,
      midpoint: 100,
      roundness: -100,
      feather: 0,
    });
    expect(isNeutralProDevelop(settings)).toBe(false);
  });

  it('normalizes partial and out-of-range inputs via setAll', () => {
    const store = useProDevelopStore.getState();
    store.setAll({
      presence: { vibrance: 500, clarity: -20 },
      colorGrading: {
        shadows: { hue: 180, saturation: 50 },
        blending: 75,
      },
      denoise: { color: 25 },
      postCropVignette: { amount: 40, feather: 80 },
    });

    const { settings } = useProDevelopStore.getState();
    expect(settings).toEqual({
      presence: { vibrance: 100, texture: 0, clarity: -20, dehaze: 0 },
      colorGrading: {
        shadows: { hue: 180, saturation: 50, luminance: 0 },
        midtones: { hue: 0, saturation: 0, luminance: 0 },
        highlights: { hue: 0, saturation: 0, luminance: 0 },
        blending: 75,
        balance: 0,
      },
      denoise: { luminance: 0, color: 25, defringe: 0 },
      postCropVignette: { amount: 40, midpoint: 50, roundness: 0, feather: 80 },
    });

    store.setAll(null);
    expect(useProDevelopStore.getState().settings).toEqual(DEFAULT_PRO_DEVELOP);
    expect(isNeutralProDevelop(useProDevelopStore.getState().settings)).toBe(true);
  });

  it('resets individual sections without affecting other sections', () => {
    const store = useProDevelopStore.getState();
    store.setPresence('clarity', 35);
    store.setColorWheel('highlights', { hue: 40, saturation: 25, luminance: 10 });
    store.setGradingMix({ blending: 70, balance: 20 });
    store.setDenoise('luminance', 45);
    store.setPostCropVignette('amount', -30);

    store.resetSection('presence');
    expect(useProDevelopStore.getState().settings.presence).toEqual(
      DEFAULT_PRO_DEVELOP.presence,
    );
    expect(useProDevelopStore.getState().settings.colorGrading.highlights.saturation).toBe(25);
    expect(useProDevelopStore.getState().settings.denoise.luminance).toBe(45);
    expect(useProDevelopStore.getState().settings.postCropVignette.amount).toBe(-30);

    store.resetSection('colorGrading');
    expect(useProDevelopStore.getState().settings.colorGrading).toEqual(
      DEFAULT_PRO_DEVELOP.colorGrading,
    );
    expect(useProDevelopStore.getState().settings.denoise.luminance).toBe(45);

    store.resetSection('denoise');
    expect(useProDevelopStore.getState().settings.denoise).toEqual(
      DEFAULT_PRO_DEVELOP.denoise,
    );
    expect(useProDevelopStore.getState().settings.postCropVignette.amount).toBe(-30);

    store.resetSection('postCropVignette');
    expect(useProDevelopStore.getState().settings.postCropVignette).toEqual(
      DEFAULT_PRO_DEVELOP.postCropVignette,
    );
    expect(isNeutralProDevelop(useProDevelopStore.getState().settings)).toBe(true);
  });

  it('resets all sections to neutral defaults via resetAll', () => {
    const store = useProDevelopStore.getState();
    store.setPresence('dehaze', 55);
    store.setColorWheel('shadows', { hue: 220, saturation: 40, luminance: -10 });
    store.setDenoise('defringe', 20);
    store.setPostCropVignette('amount', -50);
    expect(isNeutralProDevelop(useProDevelopStore.getState().settings)).toBe(false);

    store.resetAll();
    const { settings } = useProDevelopStore.getState();
    expect(settings).toEqual(DEFAULT_PRO_DEVELOP);
    expect(isNeutralProDevelop(settings)).toBe(true);
  });
});
