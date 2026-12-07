/**
 * WO-HF-04.1 · FIX-05 — the workspace session keeps mask layers per photo.
 * A → B → A restores the layers (and their undo history) instead of dropping
 * them with the photo that produced them.
 */
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/engine/image/decoder', () => ({
  decodeImageFile: vi.fn(async (file: File) => ({
    workspaceKey: file.name,
    name: file.name,
    sourceUrl: `blob:${file.name}`,
    originalWidth: 64,
    originalHeight: 48,
    previewWidth: 64,
    previewHeight: 48,
    previewCanvas: document.createElement('canvas'),
    originalElement: new Image(),
  })),
}));
vi.mock('../src/engine/image/thumbnails', () => ({ clearThumbnails: vi.fn(), requestThumbnail: vi.fn() }));

import { useWorkspaceStore as ws } from '../src/stores/workspaceStore';
import { useEditorStore as editor } from '../src/stores/editorStore';
import { normalizeMaskLayerState, type MaskLayer } from '../src/engine/contracts/maskLayers';

const entry = (name: string) => ({ id: name, name, path: name, getFile: async () => new File(['x'], name) });

const colorLayer: MaskLayer = {
  id: 'layer-restored',
  name: 'Sky',
  sourceImageId: 'a',
  sources: [{ type: 'color', mode: 'add', samples: [{ r: 0.4, g: 0.6, b: 0.9 }], space: 'hsv', tolerance: 0.3, softness: 0.5 }],
  enabled: true,
  inverted: false,
  feather: 0,
  opacity: 1,
  adjustment: { saturation: -40 },
  revision: 2,
  adjustmentRevision: 3,
};

beforeEach(() => {
  ws.getState().close();
  editor.setState({ image: null });
  ws.getState().setEntries([entry('a'), entry('b')], 'Folder');
});

it('restores mask layers and their history when a photo is reopened', async () => {
  await ws.getState().select('a');
  editor.getState().setMaskLayers(normalizeMaskLayerState({ version: 1, enabled: true, layers: [colorLayer] }));
  const historyAfterEdit = editor.getState().history.length;
  expect(editor.getState().maskLayers.layers).toHaveLength(1);

  await ws.getState().select('b');
  expect(editor.getState().maskLayers.layers).toHaveLength(0);

  await ws.getState().select('a');
  const restored = editor.getState().maskLayers;
  expect(restored.enabled).toBe(true);
  expect(restored.layers).toHaveLength(1);
  expect(restored.layers[0].id).toBe('layer-restored');
  expect(restored.layers[0].adjustment).toEqual({ saturation: -40 });
  expect(restored.layers[0].adjustmentRevision).toBe(3);
  expect(editor.getState().history.length).toBe(historyAfterEdit);

  // Undo after the restore goes back to the restored photo's own state, not B's.
  editor.getState().undo();
  expect(editor.getState().maskLayers.layers).toHaveLength(0);
  editor.getState().redo();
  expect(editor.getState().maskLayers.layers).toHaveLength(1);
});
