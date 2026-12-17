/**
 * Kept's header, a button inside the list — in All (`UnifiedList`'s pane) and in the Clips scope
 * (`PinnedSection`) — and the panel's one keyboard rule: the search field holds the keyboard, and
 * ↵ acts on the row drawn as selected (`FooterActions` says why at length).
 *
 * A button there breaks the rule two ways, and the first two handlers below are the two halves of
 * keeping it. The third holds the header to the rows' own rule for a double-click: one press.
 */
import type { KeyboardEvent, MouseEvent } from 'react';
import { isImeKeystroke } from './accelerator';

/**
 * A click presses the header and leaves the keyboard with the field, as `ScopeChip`'s click does.
 * A header that took focus made the next ↵ fold Kept again while the cursor was drawn on a clip:
 * a cursor drawn where ↵ does something else (AGENTS.md §1.1).
 */
export function keepTheFieldFocused(event: MouseEvent): void {
  event.preventDefault();
}

/**
 * ↵ and Space on a header that does have focus press it — and go no further. The panel's keymap
 * listens on `document`, so a press it saw pasted the selected row and cancelled the button's own
 * activation: ↵ on "Kept" pasted a clip and folded nothing. Stopping it here, below `document`, is
 * the mechanism `FooterActions` and `RenameField` rely on; the browser then presses the button.
 */
export function keepsItsOwnPress(event: KeyboardEvent): void {
  if (isImeKeystroke(event.nativeEvent)) return;
  if (event.metaKey || event.altKey || event.ctrlKey) return;
  if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
}

/**
 * A click presses the header once per run of clicks, as a row's click does (`UnifiedList`: only
 * the first click of a run, `detail` 1, acts). A double-click is two clicks, and each toggled:
 * Kept folded and opened again, so it looked as if nothing had happened, and the setting was
 * written twice (final review M5). The press ↵ or Space makes is a click with `detail` 0, and counts.
 */
export function pressedOnce(press: () => void): (event: MouseEvent) => void {
  return (event) => {
    if (event.detail > 1) return;
    press();
  };
}
