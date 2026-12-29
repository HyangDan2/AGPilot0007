import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CropOverlay } from '../src/components/geometry/CropOverlay';
import { SpotHealOverlay } from '../src/components/masks/SpotHealOverlay';
import { EMPTY_SPOT_HEAL_STATE, MAX_SPOT_HEALS } from '../src/engine/local/spotHeal';
import { useEditorStore } from '../src/stores/editorStore';
import { useSpotHealStore } from '../src/stores/spotHealStore';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function resetSpotHealStore(): void {
  useSpotHealStore.setState(useSpotHealStore.getInitialState(), true);
}

describe('useSpotHealStore', () => {
  beforeEach(() => {
    resetSpotHealStore();
  });

  it('initializes with EMPTY_SPOT_HEAL_STATE and expected defaults', () => {
    const store = useSpotHealStore.getState();
    expect(store.state).toEqual(EMPTY_SPOT_HEAL_STATE);
    expect(store.editing).toBe(false);
    expect(store.activeMode).toBe('heal');
    expect(store.brushRadius).toBe(0.03);
    expect(store.feather).toBe(0.5);
    expect(store.opacity).toBe(1);
    expect(store.selectedSpotId).toBeNull();
  });

  it('clamps brushRadius, feather, and opacity and handles non-finite inputs', () => {
    const store = useSpotHealStore.getState();

    store.setBrushRadius(0.0001);
    expect(useSpotHealStore.getState().brushRadius).toBe(0.005);
    store.setBrushRadius(0.9);
    expect(useSpotHealStore.getState().brushRadius).toBe(0.2);
    store.setBrushRadius(Number.NaN);
    expect(useSpotHealStore.getState().brushRadius).toBe(0.03);

    store.setFeather(-0.4);
    expect(useSpotHealStore.getState().feather).toBe(0);
    store.setFeather(1.7);
    expect(useSpotHealStore.getState().feather).toBe(1);
    store.setFeather(Number.POSITIVE_INFINITY);
    expect(useSpotHealStore.getState().feather).toBe(0.5);

    store.setOpacity(-1);
    expect(useSpotHealStore.getState().opacity).toBe(0);
    store.setOpacity(2.5);
    expect(useSpotHealStore.getState().opacity).toBe(1);
    store.setOpacity(Number.NaN);
    expect(useSpotHealStore.getState().opacity).toBe(1);
  });

  it('switches modes and applies active parameters when adding spots', () => {
    const store = useSpotHealStore.getState();
    store.setBrushRadius(0.05);
    store.setFeather(0.25);
    store.setOpacity(0.8);

    const healId = store.addSpot({ x: 0.4, y: 0.5 });
    expect(healId).toBeTruthy();

    store.setActiveMode('clone');
    store.setBrushRadius(0.08);
    const cloneId = store.addSpot({ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.7 });
    expect(cloneId).toBeTruthy();

    const next = useSpotHealStore.getState();
    expect(next.activeMode).toBe('clone');
    expect(next.state.enabled).toBe(true);
    expect(next.state.spots).toHaveLength(2);
    expect(next.selectedSpotId).toBe(cloneId);

    const [first, second] = next.state.spots;
    expect(first.mode).toBe('heal');
    expect(first.radius).toBe(0.05);
    expect(first.feather).toBe(0.25);
    expect(first.opacity).toBe(0.8);
    expect(first.target).toEqual({ x: 0.4, y: 0.5 });
    expect(first.source.x).toBeCloseTo(0.4 + 0.05 * 2.4, 6);
    expect(first.source.y).toBe(0.5);

    expect(second.mode).toBe('clone');
    expect(second.radius).toBe(0.08);
    expect(second.target).toEqual({ x: 0.2, y: 0.3 });
    expect(second.source).toEqual({ x: 0.6, y: 0.7 });
  });

  it('clamps target and default/explicit source coordinates into [0, 1]', () => {
    const store = useSpotHealStore.getState();
    store.setBrushRadius(0.1);

    const id1 = store.addSpot({ x: 0.95, y: 1.4 });
    const id2 = store.addSpot({ x: -0.2, y: 0.5 }, { x: -1, y: 2 });

    const spots = useSpotHealStore.getState().state.spots;
    expect(spots.find((s) => s.id === id1)?.target).toEqual({ x: 0.95, y: 1 });
    expect(spots.find((s) => s.id === id1)?.source).toEqual({ x: 1, y: 1 });
    expect(spots.find((s) => s.id === id2)?.target).toEqual({ x: 0, y: 0.5 });
    expect(spots.find((s) => s.id === id2)?.source).toEqual({ x: 0, y: 1 });
  });

  it('moves, selects, deletes, toggles enabled, loads, and resets spots', () => {
    const store = useSpotHealStore.getState();
    const id1 = store.addSpot({ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.4 })!;
    const id2 = store.addSpot({ x: 0.5, y: 0.5 }, { x: 0.7, y: 0.7 })!;

    expect(useSpotHealStore.getState().selectedSpotId).toBe(id2);

    store.selectSpot(id1);
    expect(useSpotHealStore.getState().selectedSpotId).toBe(id1);

    store.moveSpotTarget(id1, { x: -0.3, y: 0.8 });
    store.moveSpotSource(id1, { x: 1.2, y: 0.1 });
    const moved = useSpotHealStore.getState().state.spots.find((s) => s.id === id1)!;
    expect(moved.target).toEqual({ x: 0, y: 0.8 });
    expect(moved.source).toEqual({ x: 1, y: 0.1 });

    // Selecting nonexistent spot clears selection
    store.selectSpot('does-not-exist');
    expect(useSpotHealStore.getState().selectedSpotId).toBeNull();

    // Deleting selected spot clears selectedSpotId
    store.selectSpot(id2);
    store.deleteSpot(id2);
    expect(useSpotHealStore.getState().state.spots.map((s) => s.id)).toEqual([id1]);
    expect(useSpotHealStore.getState().selectedSpotId).toBeNull();

    // setEnabled toggles top-level enabled flag
    store.setEnabled(false);
    expect(useSpotHealStore.getState().state.enabled).toBe(false);
    store.setEnabled(true);
    expect(useSpotHealStore.getState().state.enabled).toBe(true);

    // loadState normalizes external state
    store.loadState({
      enabled: true,
      spots: [
        {
          id: 'loaded-1',
          mode: 'clone',
          target: { x: 0.3, y: 0.4 },
          source: { x: 1.5, y: -0.2 },
          radius: 0.9,
          feather: -1,
          opacity: 2,
          enabled: true,
        },
      ],
    });
    const loaded = useSpotHealStore.getState();
    expect(loaded.state.spots).toHaveLength(1);
    expect(loaded.state.spots[0].source).toEqual({ x: 1, y: 0 });
    expect(loaded.state.spots[0].opacity).toBe(1);
    expect(loaded.selectedSpotId).toBeNull();

    // resetAll clears back to EMPTY_SPOT_HEAL_STATE
    store.selectSpot('loaded-1');
    store.resetAll();
    const afterReset = useSpotHealStore.getState();
    expect(afterReset.state).toEqual(EMPTY_SPOT_HEAL_STATE);
    expect(afterReset.selectedSpotId).toBeNull();
  });

  it('enforces the MAX_SPOT_HEALS cap', () => {
    const store = useSpotHealStore.getState();
    for (let i = 0; i < MAX_SPOT_HEALS; i++) {
      const id = store.addSpot({ x: (i % 10) / 10, y: 0.5 });
      expect(id).toBeTruthy();
    }
    expect(useSpotHealStore.getState().state.spots).toHaveLength(MAX_SPOT_HEALS);

    const overflow = store.addSpot({ x: 0.5, y: 0.5 });
    expect(overflow).toBeNull();
    expect(useSpotHealStore.getState().state.spots).toHaveLength(MAX_SPOT_HEALS);
  });
});

describe('CropOverlay and SpotHealOverlay rendering', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    resetSpotHealStore();
    useEditorStore.setState(useEditorStore.getInitialState(), true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
    }
    container?.remove();
    container = null;
    root = null;
  });

  it('CropOverlay returns null when inactive and renders 3x3 grid + 8 handles when active', () => {
    act(() => {
      root!.render(React.createElement(CropOverlay, { active: false }));
    });
    expect(container!.querySelector('[data-testid="crop-overlay"]')).toBeNull();

    act(() => {
      root!.render(React.createElement(CropOverlay, { active: true }));
    });
    const overlay = container!.querySelector('[data-testid="crop-overlay"]') as HTMLDivElement;
    expect(overlay).not.toBeNull();
    expect(overlay.querySelector('[data-testid="crop-grid-v1"]')).not.toBeNull();
    expect(overlay.querySelector('[data-testid="crop-grid-v2"]')).not.toBeNull();
    expect(overlay.querySelector('[data-testid="crop-grid-h1"]')).not.toBeNull();
    expect(overlay.querySelector('[data-testid="crop-grid-h2"]')).not.toBeNull();
    expect(overlay.querySelector('[data-testid="crop-move-area"]')).not.toBeNull();

    for (const handle of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
      expect(overlay.querySelector(`[data-testid="crop-handle-${handle}"]`)).not.toBeNull();
    }

    // Mock bounding box and drag nw handle inward, committing on pointerup
    overlay.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100 } as DOMRect);

    const nw = overlay.querySelector('[data-testid="crop-handle-nw"]') as HTMLButtonElement;
    act(() => {
      nw.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 0, clientY: 0, button: 0, pointerType: 'mouse' }));
    });
    act(() => {
      overlay.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 40, clientY: 20 }));
    });
    // Not committed yet until pointerup
    expect(useEditorStore.getState().geometry.crop).toBeNull();

    act(() => {
      overlay.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 40, clientY: 20 }));
    });
    const committed = useEditorStore.getState().geometry.crop;
    expect(committed).not.toBeNull();
    expect(committed!.x).toBeCloseTo(0.2, 5);
    expect(committed!.y).toBeCloseTo(0.2, 5);
    expect(committed!.width).toBeCloseTo(0.8, 5);
    expect(committed!.height).toBeCloseTo(0.8, 5);
  });

  it('SpotHealOverlay returns null when not editing and places/deletes/resets spots when editing', () => {
    act(() => {
      root!.render(React.createElement(SpotHealOverlay));
    });
    expect(container!.querySelector('[data-testid="spot-heal-overlay"]')).toBeNull();

    act(() => {
      useSpotHealStore.getState().setEditing(true);
    });
    const overlay = container!.querySelector('[data-testid="spot-heal-overlay"]') as HTMLDivElement;
    expect(overlay).not.toBeNull();

    overlay.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 } as DOMRect);

    act(() => {
      overlay.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 100, button: 0, pointerType: 'mouse' }));
    });

    const spots = useSpotHealStore.getState().state.spots;
    expect(spots).toHaveLength(1);
    expect(spots[0].target).toEqual({ x: 0.5, y: 0.5 });

    const spotId = spots[0].id;
    expect(overlay.querySelector(`[data-testid="spot-heal-target-${spotId}"]`)).not.toBeNull();
    expect(overlay.querySelector(`[data-testid="spot-heal-source-${spotId}"]`)).not.toBeNull();
    expect(overlay.querySelector(`[data-testid="spot-heal-line-${spotId}"]`)).not.toBeNull();

    // Switch mode via toolbar button
    const cloneBtn = overlay.querySelector('[data-testid="spot-heal-mode-clone"]') as HTMLButtonElement;
    act(() => {
      cloneBtn.click();
    });
    expect(useSpotHealStore.getState().activeMode).toBe('clone');

    // Delete selected via toolbar button
    const deleteBtn = overlay.querySelector('[data-testid="spot-heal-delete"]') as HTMLButtonElement;
    act(() => {
      deleteBtn.click();
    });
    expect(useSpotHealStore.getState().state.spots).toHaveLength(0);

    // Done button closes editing
    const doneBtn = overlay.querySelector('[data-testid="spot-heal-done"]') as HTMLButtonElement;
    act(() => {
      doneBtn.click();
    });
    expect(container!.querySelector('[data-testid="spot-heal-overlay"]')).toBeNull();
  });
});
