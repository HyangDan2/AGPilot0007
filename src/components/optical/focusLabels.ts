/**
 * WO-HF-02 · WO-05 follow-up — focus-plane wording.
 *
 * `selectFocusPlane()` answers with `source: 'subject' | 'manual' | 'fallback'`.
 * The panel used to print "Focused on the subject" for every automatic plane,
 * including the fallback the engine takes when there is no usable subject matte
 * (no matte yet, or fewer than 1 % of the frame under it). In that case the plane
 * is the *scene's* median depth, not the subject's, so the label promised
 * something the render was not doing. Keeping the wording in one module makes
 * the three cases impossible to confuse again and lets the panel and its tests
 * agree on the exact strings.
 */
import type { FocusSelection } from '../../engine/optical/hybridOptics';

/** What the displayed focus plane actually came from. */
export type FocusLabelSource = 'manual' | 'subject' | 'fallback' | 'pending';

export interface FocusLabelState {
  /** The plane the engine derives for this frame; null while no depth map exists. */
  selection: FocusSelection | null;
  /** True when the user moved the focus point off Auto (`depthFocus != null`). */
  manualDepth: boolean;
}

export function focusLabelSource({ selection, manualDepth }: FocusLabelState): FocusLabelSource {
  if (manualDepth) return 'manual';
  if (!selection) return 'pending';
  return selection.source === 'fallback' ? 'fallback' : 'subject';
}

const plane = (selection: FocusSelection): string =>
  `depth ${selection.depth.toFixed(2)}, band ${selection.range.toFixed(2)}`;

export function focusSourceLabel(state: FocusLabelState): string {
  const source = focusLabelSource(state);
  const selection = state.selection;
  switch (source) {
    case 'manual':
      return 'Manual focus point';
    case 'subject':
      return `Focused on the subject (${plane(selection!)})`;
    case 'fallback':
      // No subject matte: say so instead of claiming a subject plane. The plane
      // shown is the scene median, which is exactly what the render uses.
      return `Scene focus — no subject matte (${plane(selection!)})`;
    default:
      return 'Awaiting a depth map';
  }
}

/**
 * One-line explanation under a fallback plane: the fix is the `Auto subject`
 * button in the matte section, so the hint points there instead of leaving the
 * user to wonder why the person is not the focus.
 */
export function focusSourceHint(source: FocusLabelSource): string | null {
  if (source !== 'fallback') return null;
  return 'Add a subject matte (Auto subject) to focus on the person instead of the scene.';
}
