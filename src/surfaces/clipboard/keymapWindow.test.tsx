/**
 * The panel's two `document` keymaps — the mode's (`modeKeymap`) and the hub's own keys
 * (`onHubKeyDown`) — answer a key with the state on screen, even one pressed the moment that state
 * changed. The release gate's first root cause was a listener bound in `useEffect`, which React
 * runs after the commit that drew the change, so a key in between reached the previous render's
 * (`../dibs-spec/app-docs/superpowers/release-gate-2026-10-28.md`); ff1's re-check suspected these two of it, both
 * still bound that way.
 *
 * **ff2 checked them and called the mode keymap safe, on a premise that does not hold.** It said a
 * keymap that changes as the rows change is safe because the old one acts on the row the cursor had
 * been on, which the cursor follows. That is true of a list that changes, and false of an empty list
 * that becomes a full one: the old keymap has no row at all, so a chord pressed in the frame the
 * `!` history first appeared — ⌥⌫, ↵, ⌘R, ⌘E, ⌘T, ⌥P — met a keymap with nothing to act on, and
 * did nothing. So the mode keymap is bound in a layout effect now, as `List`, `ActionsPanel` and
 * `StickySurface` bind theirs, and the shell's scenario below fails when it is bound a task late.
 *
 * The other two scenarios are guards, kept from ff2: Settings opened over the list by Rust (the
 * status item's "Settings…") and an error toast after a refusal. A trace of every `keydown` binding
 * showed both listeners unbound and re-bound before the earliest observer ran even while the mode
 * keymap was passive: React flushed those commits' passive effects in the same task — most likely
 * because a layout effect in them sets state, which React renders at once, flushing the pending
 * passive effects first. Each fails when the binding (the toast's) or the unbinding (Settings') is
 * made a task late.
 *
 * Each presses its key from a MutationObserver that sees the change — the earliest anything can —
 * and makes the change outside `act()`, as Rust's event or a command's answer lands, so the commit
 * is React's own scheduling (`src/ui/List.test.tsx`).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ShellHistoryEntry } from '@dibs/api';
import { beforeEach, describe, expect, it } from 'vitest';

// The clipboard double with the `shell_*` commands added; everything else is `./testing`'s own.
vi.mock('../../ipc/client', () => import('./shell/surfaceFake'));

import { ClipboardSurface } from './ClipboardSurface';
import {
  callsTo,
  defaultFakeSettings,
  emitMock,
  fake,
  holdCommand,
  makeClip,
  resetFake,
  resetShellFake,
  shellFake,
} from './shell/surfaceFake';

const RETRY = makeClip({ id: 'retry', previewText: 'retry function with backoff' });

beforeEach(() => {
  resetFake();
  resetShellFake();
  fake.settings = defaultFakeSettings();
});

async function renderClips(): Promise<void> {
  fake.clips = [RETRY];
  render(<ClipboardSurface initialMode="clips" />);
  await waitFor(() => expect(callsTo('list_clips').length).toBeGreaterThan(0));
  await screen.findAllByRole('option');
}

/** `init` pressed on whatever has focus, from the first DOM change after which `seen()` holds. */
function pressWhen(init: KeyboardEventInit, seen: () => boolean): { pressed: () => boolean; stop: () => void } {
  let pressed = false;
  const observer = new MutationObserver(() => {
    if (pressed || !seen()) return;
    pressed = true;
    fireEvent.keyDown(document.activeElement ?? document.body, init);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { pressed: () => pressed, stop: () => observer.disconnect() };
}

describe('Scenario: a key pressed the moment the panel changed under it', () => {
  it('When Rust opens Settings over the list, Then a ↵ in Settings pastes nothing from the list beneath', async () => {
    await renderClips();
    const enter = pressWhen({ key: 'Enter' }, () => document.querySelector('.dibs-hub-settingspane') !== null);
    try {
      // The status item's "Settings…", as Rust sends it: not a keystroke the panel made.
      emitMock('surface:shown', { surface: 'clipboard', pane: 'General' });
      await waitFor(() => expect(enter.pressed()).toBe(true));
    } finally {
      enter.stop();
    }
    await act(async () => {});
    expect(callsTo('paste_clip')).toHaveLength(0);
  });

  it('When a refusal puts an error toast up, Then a ⎋ at once dismisses it, and nothing else happens', async () => {
    await renderClips();
    fake.failures.set('paste_clip', 'disk full');
    const escape = pressWhen({ key: 'Escape' }, () => document.querySelector('.dibs-toast') !== null);
    try {
      // The ↵ is a keystroke; the refusal, and so the toast, lands after it.
      fireEvent.keyDown(screen.getByLabelText('Search clipboard history'), { key: 'Enter' });
      await waitFor(() => expect(escape.pressed()).toBe(true));
    } finally {
      escape.stop();
    }
    await act(async () => {});
    expect(document.querySelector('.dibs-toast')).toBeNull();
    // The ⎋ was the toast's: the Clips chip is still on, and the window was not hidden.
    expect(document.querySelector('.dibs-hub-root')!.getAttribute('data-mode')).toBe('clips');
    expect(callsTo('hide_surface')).toHaveLength(0);
  });
});

/** A command run once, whose output is still kept — so every chord below has something to do. */
const DATE: ShellHistoryEntry = {
  command: 'date',
  pinned: false,
  alias: null,
  runCount: 1,
  provenance: 'typed',
  lastRun: {
    id: 'old-1',
    command: 'date',
    cwd: '/Users/me',
    startedAt: 1,
    exit: { code: 0, signal: null, ms: 3, timedOut: false, killed: false },
    firstLine: 'Mon',
    redacted: false,
    outputCut: false,
    outputPurged: false,
    provenance: 'typed',
    stdinKind: null,
    parentRunId: null,
    threadId: 'old-1',
  },
};

/**
 * The chords a `!` history row answers, each with what it does there.
 *
 * Each is `event.code` and the modifier flags, as a Mac sends it: ⌥P arrives as `π` and the keymap
 * matches the code (AGENTS.md §2). ⌘R, ⌘E and ⌘T are `metaKey` in `useShell` itself, not a
 * `CmdOrCtrl` accelerator, so jsdom's Control does not come into it; ⌥P and ⌥⌫ are the
 * `hotkey.pin` and `hotkey.delete` defaults, which name ⌥ and nothing else.
 */
const SHELL_CHORDS: ReadonlyArray<{ readonly chord: string; readonly does: string; readonly init: KeyboardEventInit; readonly done: () => boolean }> = [
  {
    chord: '⌥⌫',
    does: 'asks before deleting it',
    init: { key: 'Backspace', code: 'Backspace', altKey: true },
    done: () => screen.queryByText(/Press ⌥⌫ again/) !== null,
  },
  { chord: '↵', does: 'pastes its last output', init: { key: 'Enter', code: 'Enter' }, done: () => shellFake.pasted.includes('old-1') },
  { chord: '⌘R', does: 'runs it again', init: { key: 'r', code: 'KeyR', metaKey: true }, done: () => shellFake.runs.length === 1 },
  {
    chord: '⌘E',
    does: 'puts it in the field',
    init: { key: 'e', code: 'KeyE', metaKey: true },
    done: () => (screen.getByLabelText('Search everything') as HTMLInputElement).value === 'date',
  },
  { chord: '⌘T', does: 'sends it to the terminal', init: { key: 't', code: 'KeyT', metaKey: true }, done: () => shellFake.terminal.length === 1 },
  { chord: '⌥P', does: 'pins it', init: { key: 'π', code: 'KeyP', altKey: true }, done: () => callsTo('shell_pin').length === 1 },
];

describe('Scenario: a shell chord pressed in the frame the history first appears', () => {
  it.each(SHELL_CHORDS)('When $chord is pressed as the first history row is drawn, Then it $does', async ({ init, done }) => {
    fake.settings = { ...defaultFakeSettings(), 'shell.enabled': true };
    shellFake.history = [DATE];
    const user = userEvent.setup();
    render(<ClipboardSurface />);
    await waitFor(() => expect(callsTo('list_clips').length).toBeGreaterThan(0));

    // Typed `!` makes the chip over an empty list: the history is asked for and held.
    const release = holdCommand('shell_history');
    await user.type(screen.getByLabelText('Search everything'), '!');
    await waitFor(() => expect(callsTo('shell_history').length).toBeGreaterThan(0));
    expect(document.querySelector('.dibs-hub-shellrow[data-kind="history"]')).toBeNull();

    // Then it lands — outside `act()`, as a command's answer does in the app — and fills the list.
    const press = pressWhen(init, () => document.querySelector('.dibs-hub-shellrow[data-kind="history"]') !== null);
    try {
      release();
      await waitFor(() => expect(press.pressed()).toBe(true));
    } finally {
      press.stop();
    }

    await waitFor(() => expect(done()).toBe(true));
  });
});
