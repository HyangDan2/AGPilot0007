import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURE_VISIBILITY, isFeatureVisible } from '../src/config/featureVisibility';

const read = (relative: string) => readFileSync(path.resolve(process.cwd(), relative), 'utf8');

describe('feature visibility policy (HOTFIX — Mobile Legacy UI Removal)', () => {
  it('keeps Geometry, Local Masks and legacy lens controls off for every layout', () => {
    expect(FEATURE_VISIBILITY.geometry).toBe(false);
    expect(FEATURE_VISIBILITY.localMasks).toBe(false);
    expect(FEATURE_VISIBILITY.legacyLensBlurControls).toBe(false);
    expect(isFeatureVisible('geometry')).toBe(false);
    expect(isFeatureVisible('localMasks')).toBe(false);
  });

  it('keeps the subject-matte × PSF lens blur and RAW develop available', () => {
    expect(isFeatureVisible('subjectMatteLensBlur')).toBe(true);
    expect(isFeatureVisible('rawDevelop')).toBe(true);
  });

  it('has no Geometry / Local Masks renderer left in the shared tool stack', () => {
    const tools = read('src/components/PhaseTools.tsx');
    expect(tools).not.toMatch(/GeometryPanel|MaskControls|MaskListPanel|geometry-panel|mask-panel/);
    const lensOverlay = read('src/components/optical/LensBlurOverlayPanel.tsx');
    expect(lensOverlay).toMatch(/isFeatureVisible\('subjectMatteLensBlur'\)/);
  });

  it('has no Geometry / Local Masks canvas entry point left in the viewport', () => {
    const viewport = read('src/components/Viewport.tsx');
    expect(viewport).not.toMatch(/GeometryOverlay|MaskEditingOverlay|LEGACY_GEOMETRY_UI|LEGACY_LOCAL_MASKS_UI/);
  });

  it('leaves no legacy UI module that a layout could mount again', () => {
    for (const legacy of [
      'src/components/geometry/GeometryPanel.tsx',
      'src/components/geometry/GeometryOverlay.tsx',
      'src/components/masks/MaskListPanel.tsx',
      'src/components/masks/MaskOverlay.tsx',
      'src/components/masks/MasksWorkspace.tsx',
    ]) {
      expect(existsSync(path.resolve(process.cwd(), legacy)), legacy).toBe(false);
    }
  });
});
