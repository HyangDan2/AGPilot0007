import { useEditorStore } from '../stores/editorStore';
import { useSpotHealStore } from '../stores/spotHealStore';
import { useUIStore } from '../stores/uiStore';

export type ShortcutCategory = 'Navigation' | 'View' | 'Tools' | 'Edit';

export interface ShortcutSpec {
  key: string;
  label: string;
  category: ShortcutCategory;
  description: string;
}

export const STUDIO_SHORTCUTS: readonly ShortcutSpec[] = [
  {
    key: 'G',
    label: 'G',
    category: 'Navigation',
    description: 'Library Grid / Develop toggle',
  },
  {
    key: 'D',
    label: 'D',
    category: 'Navigation',
    description: 'Develop view',
  },
  {
    key: 'ArrowLeft/ArrowRight',
    label: '← / →',
    category: 'Navigation',
    description: 'Previous / Next photo in workspace',
  },
  {
    key: '?',
    label: '?',
    category: 'Navigation',
    description: 'Show Keyboard Shortcuts guide',
  },
  {
    key: 'C',
    label: 'C',
    category: 'View',
    description: 'Compare / Split Before-After',
  },
  {
    key: '\\',
    label: '\\',
    category: 'View',
    description: 'Toggle Original (Before/After)',
  },
  {
    key: 'Y',
    label: 'Y',
    category: 'View',
    description: 'Toggle Split Comparison',
  },
  {
    key: 'J',
    label: 'J',
    category: 'View',
    description: 'Toggle Highlight & Shadow Clipping overlay',
  },
  {
    key: 'W',
    label: 'W',
    category: 'Tools',
    description: 'Toggle White Balance Eyedropper',
  },
  {
    key: 'R',
    label: 'R',
    category: 'Tools',
    description: 'Toggle interactive 3×3 Crop overlay',
  },
  {
    key: 'Q',
    label: 'Q',
    category: 'Tools',
    description: 'Toggle Spot Heal / Clone brush',
  },
  {
    key: 'Escape',
    label: 'Esc',
    category: 'Tools',
    description: 'Close active tool / modal',
  },
  {
    key: 'Mod+Z',
    label: 'Ctrl/Cmd + Z',
    category: 'Edit',
    description: 'Undo',
  },
  {
    key: 'Mod+Shift+Z',
    label: 'Ctrl/Cmd + Shift + Z / Ctrl/Cmd + Y',
    category: 'Edit',
    description: 'Redo',
  },
] as const;

/**
 * Returns true if the event target is a form control or contenteditable element
 * where single-key studio shortcuts should not fire.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as Partial<HTMLElement>;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  if (attr === 'false') return false;
  if (attr === 'true' || attr === '') return true;
  if (el.isContentEditable === true) return true;
  return false;
}

/**
 * Global keyboard shortcut dispatcher for Film Studio.
 * Returns true and calls `e.preventDefault()` when a shortcut is handled.
 */
export function handleStudioKeyDown(e: KeyboardEvent): boolean {
  if (isEditableTarget(e.target)) return false;

  const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
  const ui = useUIStore.getState();
  const editor = useEditorStore.getState();

  // `?` (or Shift + `/`) toggles the Keyboard Shortcuts modal from any view.
  if (!hasModifier && (e.key === '?' || (e.key === '/' && e.shiftKey))) {
    ui.setShortcutsOpen(!ui.shortcutsOpen);
    e.preventDefault();
    return true;
  }

  // `Escape` closes the shortcuts modal first, then active editor tools in order.
  if (!hasModifier && e.key === 'Escape') {
    if (ui.shortcutsOpen) {
      ui.setShortcutsOpen(false);
      e.preventDefault();
      return true;
    }
    if (editor.currentView === 'editor') {
      if (ui.cropOverlayOpen) {
        ui.setCropOverlayOpen(false);
        e.preventDefault();
        return true;
      }
      const spotHeal = useSpotHealStore.getState();
      if (spotHeal.editing) {
        spotHeal.setEditing(false);
        e.preventDefault();
        return true;
      }
      if (ui.wbDropperActive) {
        ui.setWbDropperActive(false);
        e.preventDefault();
        return true;
      }
    }
    return false;
  }

  // Remaining shortcuts are active only inside the editor view.
  if (editor.currentView !== 'editor') return false;

  const lower = e.key.toLowerCase();

  // Undo / Redo: Ctrl/Cmd + Z, Ctrl/Cmd + Shift + Z, Ctrl/Cmd + Y
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (lower === 'z' && !e.shiftKey) {
      editor.undo();
      e.preventDefault();
      return true;
    }
    if ((lower === 'z' && e.shiftKey) || (lower === 'y' && !e.shiftKey)) {
      editor.redo();
      e.preventDefault();
      return true;
    }
    return false;
  }

  // Ignore single-key shortcuts when Ctrl, Meta, or Alt is held.
  if (hasModifier) return false;

  if (e.key === '\\') {
    editor.setCompareMode(editor.compareMode === 'original' ? 'none' : 'original');
    e.preventDefault();
    return true;
  }

  switch (lower) {
    case 'y':
      editor.setCompareMode(editor.compareMode === 'split' ? 'none' : 'split');
      e.preventDefault();
      return true;
    case 'j':
      ui.toggleAllClipping();
      e.preventDefault();
      return true;
    case 'w':
      ui.setWbDropperActive(!ui.wbDropperActive);
      e.preventDefault();
      return true;
    case 'r':
      ui.setCropOverlayOpen(!ui.cropOverlayOpen);
      e.preventDefault();
      return true;
    case 'q': {
      const spotHeal = useSpotHealStore.getState();
      spotHeal.setEditing(!spotHeal.editing);
      e.preventDefault();
      return true;
    }
    case 'g':
      ui.setViewMode(ui.viewMode === 'grid' ? 'develop' : 'grid');
      e.preventDefault();
      return true;
    case 'd':
      ui.setViewMode('develop');
      e.preventDefault();
      return true;
    case 'c':
      ui.setViewMode(ui.viewMode === 'compare' ? 'develop' : 'compare');
      e.preventDefault();
      return true;
    default:
      return false;
  }
}
