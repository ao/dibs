/**
 * The test of `OnDeviceHold`'s one claim — every control on a held screen is drawn where it stays —
 * for the three screens held on Apple's model's state: Ask's off card, the Tour, Settings › Ask.
 *
 * jsdom has no layout, so "where it stays" is read as what is drawn above a control: the text from
 * the top of the screen to the control, in document order. In these block layouts that is what
 * moves a control down when it changes, and it is exactly the jump after-0.5.1 item 8 is about —
 * about 120 px of the model's state put in above "Turn on Ask AI" after the switch was drawn.
 *
 * Not a `*.test.ts` file, so vitest does not collect it.
 */
import { within } from '@testing-library/react';

/** The text `root` draws above `control` — what moves the control down when it changes. */
export function textAbove(root: Node, control: Node): string {
  const range = document.createRange();
  range.setStart(root, 0);
  range.setEndBefore(control);
  return range.toString();
}

/** A control as a person finds it: by its role and its name. */
export interface Control {
  readonly role: 'button' | 'switch' | 'radio';
  readonly name: string;
}

/** One frame: the text above each control drawn in it, by `role “name”`. A control not drawn is absent. */
export type Frame = ReadonlyMap<string, string>;

/**
 * Every frame of `root` from before `during` until after it: the one already drawn, one for each
 * DOM change (a `MutationObserver` sees each commit React makes), and the one left at the end.
 *
 * The frame before matters as much as the others. A control drawn before the state arrived, with
 * nothing above it yet, is the defect; observing only from the first change would see the panel
 * already in, and pass.
 */
export async function framesAround(
  root: HTMLElement,
  controls: readonly Control[],
  during: () => Promise<void>,
): Promise<Frame[]> {
  const frames: Frame[] = [];
  const look = () => {
    const frame = new Map<string, string>();
    for (const { role, name } of controls) {
      const control = within(root).queryByRole(role, { name });
      if (control !== null) frame.set(`${role} “${name}”`, textAbove(root, control));
    }
    frames.push(frame);
  };
  look();
  const observer = new MutationObserver(look);
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
  try {
    await during();
  } finally {
    observer.disconnect();
  }
  look();
  return frames;
}

/** For each control, every different text drawn above it across `frames`: one, if it never moved. */
export function placesOf(frames: readonly Frame[]): Map<string, string[]> {
  const places = new Map<string, string[]>();
  for (const frame of frames) {
    for (const [control, above] of frame) {
      const seen = places.get(control) ?? [];
      if (!seen.includes(above)) seen.push(above);
      places.set(control, seen);
    }
  }
  return places;
}
