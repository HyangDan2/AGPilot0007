import { beforeEach, describe, expect, it } from 'vitest';
import {
  STUDIO_SHORTCUTS,
  handleStudioKeyDown,
  isEditableTarget,
} from '../src/utils/shortcuts';
import { useEditorStore } from '../src/stores/editorStore';
import { useUIStore } from '../src/stores/uiStore';
import { DEFAULT_ADJUSTMENTS } from '../src/types/film';

function createKeyEvent(
  key: string,
  options: KeyboardEventInit & { target?: EventTarget | null } = {},
): KeyboardEvent {
  const { target, ...init } = options;
  const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
  if (target !== undefined) {
    Object.defineProperty(event, 'target', { value: target, configurable: true });
  }
  return event;
}

describe('STUDIO_SHORTCUTS', () => {
  it('defines shortcuts across all four categories', () => {
    const categories = new Set(STUDIO_SHORTCUTS.map((s) => s.category));
    expect(categories).toEqual(new Set(['Navigation', 'View', 'Tools', 'Edit']));
    expect(STUDIO_SHORTCUTS.length).toBeGreaterThanOrEqual(12);
  });
});

describe('isEditableTarget', () => {
  it('returns true for input, textarea, select, and contenteditable="true"', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(editable)).toBe(true);
  });

  it('returns false for non-editable elements, contenteditable="false", and null', () => {
    const div = document.createElement('div');
    const button = document.createElement('button');
    const nonEditable = document.createElement('div');
    nonEditable.setAttribute('contenteditable', 'false');

    expect(isEditableTarget(div)).toBe(false);
    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(nonEditable)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe('handleStudioKeyDown', () => {
  beforeEach(() => {
    useEditorStore.setState({
      currentView: 'editor',
      compareMode: 'none',
      adjustments: { ...DEFAULT_ADJUSTMENTS },
      guidedUprightSession: null,
      maskLayerSession: null,
    });
    useUIStore.setState({
      viewMode: 'develop',
      clippingShadows: false,
      clippingHighlights: false,
      wbDropperActive: false,
      shortcutsOpen: false,
    });
  });

  it('toggles original comparison on \\', () => {
    const e1 = createKeyEvent('\\');
    expect(handleStudioKeyDown(e1)).toBe(true);
    expect(e1.defaultPrevented).toBe(true);
    expect(useEditorStore.getState().compareMode).toBe('original');

    const e2 = createKeyEvent('\\');
    expect(handleStudioKeyDown(e2)).toBe(true);
    expect(useEditorStore.getState().compareMode).toBe('none');
  });

  it('toggles split comparison on Y / y', () => {
    const e1 = createKeyEvent('y');
    expect(handleStudioKeyDown(e1)).toBe(true);
    expect(e1.defaultPrevented).toBe(true);
    expect(useEditorStore.getState().compareMode).toBe('split');

    const e2 = createKeyEvent('Y');
    expect(handleStudioKeyDown(e2)).toBe(true);
    expect(useEditorStore.getState().compareMode).toBe('none');
  });

  it('toggles highlight & shadow clipping overlay on J / j', () => {
    const e1 = createKeyEvent('j');
    expect(handleStudioKeyDown(e1)).toBe(true);
    expect(e1.defaultPrevented).toBe(true);
    expect(useUIStore.getState().clippingShadows).toBe(true);
    expect(useUIStore.getState().clippingHighlights).toBe(true);

    const e2 = createKeyEvent('J');
    expect(handleStudioKeyDown(e2)).toBe(true);
    expect(useUIStore.getState().clippingShadows).toBe(false);
    expect(useUIStore.getState().clippingHighlights).toBe(false);
  });

  it('toggles white balance eyedropper on W / w', () => {
    const e1 = createKeyEvent('w');
    expect(handleStudioKeyDown(e1)).toBe(true);
    expect(e1.defaultPrevented).toBe(true);
    expect(useUIStore.getState().wbDropperActive).toBe(true);

    const e2 = createKeyEvent('W');
    expect(handleStudioKeyDown(e2)).toBe(true);
    expect(useUIStore.getState().wbDropperActive).toBe(false);
  });

  it('switches viewMode with G, D, and C', () => {
    // G toggles grid <-> develop
    const g1 = createKeyEvent('g');
    expect(handleStudioKeyDown(g1)).toBe(true);
    expect(g1.defaultPrevented).toBe(true);
    expect(useUIStore.getState().viewMode).toBe('grid');

    const g2 = createKeyEvent('G');
    expect(handleStudioKeyDown(g2)).toBe(true);
    expect(useUIStore.getState().viewMode).toBe('develop');

    // C toggles compare <-> develop
    const c1 = createKeyEvent('c');
    expect(handleStudioKeyDown(c1)).toBe(true);
    expect(useUIStore.getState().viewMode).toBe('compare');

    // D always sets develop
    const d1 = createKeyEvent('d');
    expect(handleStudioKeyDown(d1)).toBe(true);
    expect(useUIStore.getState().viewMode).toBe('develop');

    // C again toggles back and forth
    expect(handleStudioKeyDown(createKeyEvent('C'))).toBe(true);
    expect(useUIStore.getState().viewMode).toBe('compare');
    expect(handleStudioKeyDown(createKeyEvent('c'))).toBe(true);
    expect(useUIStore.getState().viewMode).toBe('develop');
  });

  it('toggles shortcuts modal on ? and Shift+/', () => {
    const q1 = createKeyEvent('?', { shiftKey: true });
    expect(handleStudioKeyDown(q1)).toBe(true);
    expect(q1.defaultPrevented).toBe(true);
    expect(useUIStore.getState().shortcutsOpen).toBe(true);

    const q2 = createKeyEvent('/', { shiftKey: true });
    expect(handleStudioKeyDown(q2)).toBe(true);
    expect(useUIStore.getState().shortcutsOpen).toBe(false);
  });

  it('closes shortcuts modal first, then wbDropperActive on Escape', () => {
    useUIStore.setState({ shortcutsOpen: true, wbDropperActive: true });

    const esc1 = createKeyEvent('Escape');
    expect(handleStudioKeyDown(esc1)).toBe(true);
    expect(esc1.defaultPrevented).toBe(true);
    expect(useUIStore.getState().shortcutsOpen).toBe(false);
    expect(useUIStore.getState().wbDropperActive).toBe(true);

    const esc2 = createKeyEvent('Escape');
    expect(handleStudioKeyDown(esc2)).toBe(true);
    expect(esc2.defaultPrevented).toBe(true);
    expect(useUIStore.getState().wbDropperActive).toBe(false);

    const esc3 = createKeyEvent('Escape');
    expect(handleStudioKeyDown(esc3)).toBe(false);
    expect(esc3.defaultPrevented).toBe(false);
  });

  it('performs Undo on Ctrl+Z and Redo on Ctrl+Shift+Z / Ctrl+Y', () => {
    // Seed a history entry via setAdjustment
    useEditorStore.getState().setAdjustment('exposure', 40);
    expect(useEditorStore.getState().adjustments.exposure).toBe(40);
    expect(useEditorStore.getState().canUndo).toBe(true);

    const undoEv = createKeyEvent('z', { ctrlKey: true });
    expect(handleStudioKeyDown(undoEv)).toBe(true);
    expect(undoEv.defaultPrevented).toBe(true);
    expect(useEditorStore.getState().adjustments.exposure).toBe(0);

    const redoEv = createKeyEvent('z', { ctrlKey: true, shiftKey: true });
    expect(handleStudioKeyDown(redoEv)).toBe(true);
    expect(redoEv.defaultPrevented).toBe(true);
    expect(useEditorStore.getState().adjustments.exposure).toBe(40);

    // Undo with Meta+Z, Redo with Ctrl+Y
    expect(handleStudioKeyDown(createKeyEvent('z', { metaKey: true }))).toBe(true);
    expect(useEditorStore.getState().adjustments.exposure).toBe(0);

    expect(handleStudioKeyDown(createKeyEvent('y', { ctrlKey: true }))).toBe(true);
    expect(useEditorStore.getState().adjustments.exposure).toBe(40);
  });

  it('ignores single-key shortcuts when Ctrl, Meta, or Alt is pressed', () => {
    expect(handleStudioKeyDown(createKeyEvent('g', { ctrlKey: true }))).toBe(false);
    expect(useUIStore.getState().viewMode).toBe('develop');

    expect(handleStudioKeyDown(createKeyEvent('w', { metaKey: true }))).toBe(false);
    expect(useUIStore.getState().wbDropperActive).toBe(false);

    expect(handleStudioKeyDown(createKeyEvent('j', { altKey: true }))).toBe(false);
    expect(useUIStore.getState().clippingShadows).toBe(false);
  });

  it('ignores all shortcuts when an <input> is focused', () => {
    const input = document.createElement('input');
    const e1 = createKeyEvent('g', { target: input });
    expect(handleStudioKeyDown(e1)).toBe(false);
    expect(e1.defaultPrevented).toBe(false);
    expect(useUIStore.getState().viewMode).toBe('develop');

    const e2 = createKeyEvent('?', { shiftKey: true, target: input });
    expect(handleStudioKeyDown(e2)).toBe(false);
    expect(useUIStore.getState().shortcutsOpen).toBe(false);

    const e3 = createKeyEvent('z', { ctrlKey: true, target: input });
    expect(handleStudioKeyDown(e3)).toBe(false);
  });

  it('ignores editor shortcuts when currentView is home, except ? and Escape for shortcuts modal', () => {
    useEditorStore.setState({ currentView: 'home' });

    expect(handleStudioKeyDown(createKeyEvent('g'))).toBe(false);
    expect(handleStudioKeyDown(createKeyEvent('j'))).toBe(false);
    expect(handleStudioKeyDown(createKeyEvent('w'))).toBe(false);
    expect(handleStudioKeyDown(createKeyEvent('\\'))).toBe(false);
    expect(handleStudioKeyDown(createKeyEvent('y'))).toBe(false);
    expect(handleStudioKeyDown(createKeyEvent('z', { ctrlKey: true }))).toBe(false);
    expect(useUIStore.getState().viewMode).toBe('develop');
    expect(useEditorStore.getState().compareMode).toBe('none');

    // ? still opens shortcuts modal on home
    expect(handleStudioKeyDown(createKeyEvent('?', { shiftKey: true }))).toBe(true);
    expect(useUIStore.getState().shortcutsOpen).toBe(true);

    // Escape still closes shortcuts modal on home
    expect(handleStudioKeyDown(createKeyEvent('Escape'))).toBe(true);
    expect(useUIStore.getState().shortcutsOpen).toBe(false);
  });
});
