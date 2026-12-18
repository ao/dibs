/**
 * Apple's on-device model's state, wherever it is drawn — the tour, Settings › Ask, Ask's off card
 * — and the hub's one-time notice.
 *
 * The claims: the words are Rust's and drawn as sent; the one button appears only when Rust says
 * it helps, opens System Settings there, and says so when it could not; the ways out are offered
 * while the model cannot answer; the state follows `ai:on-device-changed` and a show without being
 * asked; nothing is drawn until the state is known, and a state that cannot be read is said rather
 * than guessed at or waited on for good; Ask's off card is held until then, so its switch is drawn
 * where it stays (the Tour and Settings › Ask are held the same way, and `SettingsSurface.test.tsx`
 * holds them to it); and the notice is said once, on a show, and never to a hidden panel.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../ipc/client', () => import('../clipboard/testing'));

import { callsTo, emitMock, fake, holdCommand, resetFake } from '../clipboard/testing';
import { AskOff } from './AskOff';
import { textAbove } from './holdTesting';
import { noticeDurationMs, UNREADABLE_TITLE } from './onDevice';
import { OnDeviceReadView, OnDeviceStatusView } from './OnDeviceStatus';
import { ON_DEVICE_AI_OFF } from './testing';
import type { OnDeviceStatus } from './types';
import { useOnDeviceNotice, useOnDeviceStatus } from './useOnDeviceStatus';
import { invalidateProviderCatalogue, loadProviderCatalogue } from './providerCatalogue';

/** The contract's own copy, state by state — what Rust writes. */
const AVAILABLE: OnDeviceStatus = {
  state: 'available',
  reason: null,
  title: 'Ask is on, answered on this Mac',
  detail: "Apple's on-device model answers your questions. Nothing you ask leaves this Mac.",
  askOn: true,
  appleChosen: true,
  canOpenSettings: false,
  notice: null,
};
/** Apple Intelligence off — the fixture `wireShapes.test.ts` holds to Rust's shape. */
const AI_OFF: OnDeviceStatus = ON_DEVICE_AI_OFF;
const DOWNLOADING: OnDeviceStatus = {
  ...AI_OFF,
  state: 'downloading',
  reason: 'modelNotReady',
  title: "Apple's model is downloading",
  detail: "Ask turns on by itself when it's ready. Meanwhile you can add an API key, or use a local model.",
  canOpenSettings: false,
};
const INTEL: OnDeviceStatus = {
  ...AI_OFF,
  state: 'unsupported',
  reason: 'deviceNotEligible',
  title: "Apple's on-device model can't run on this Mac",
  detail: 'It needs Apple silicon and Apple Intelligence. Ask can use your own API key or a local model with Ollama, or you can skip it.',
  canOpenSettings: false,
};

const NOTICE =
  "Ask is on now, answered on this Mac by Apple's on-device model. Nothing you ask leaves this Mac. Settings › Ask turns it off.";

beforeEach(() => {
  resetFake();
});

describe('OnDeviceStatusView', () => {
  it('draws Rust’s headline and sentence as sent, in every state', () => {
    for (const status of [AVAILABLE, AI_OFF, DOWNLOADING, INTEL]) {
      const view = render(<OnDeviceStatusView status={status} variant="settings" />);
      const region = screen.getByRole('region', { name: 'Apple on-device model' });
      expect(region).toHaveAttribute('data-state', status.state);
      expect(region).toHaveTextContent(status.title);
      expect(region).toHaveTextContent(status.detail);
      view.unmount();
    }
  });

  it('offers the Apple Intelligence button only when Rust says it helps, and it opens System Settings there', async () => {
    const user = userEvent.setup();
    const view = render(<OnDeviceStatusView status={AVAILABLE} variant="tour" />);
    expect(screen.queryByRole('button', { name: 'Open Apple Intelligence settings' })).toBeNull();
    view.unmount();

    render(<OnDeviceStatusView status={AI_OFF} variant="tour" />);
    await user.click(screen.getByRole('button', { name: 'Open Apple Intelligence settings' }));
    expect(callsTo('ask_open_settings_pane').map((call) => call.args)).toEqual([{ pane: 'appleIntelligence' }]);
  });

  it('says so when System Settings would not open, rather than doing nothing (§1.1)', async () => {
    fake.failures.set('ask_open_settings_pane', 'Launch Services refused the URL');
    const user = userEvent.setup();
    render(<OnDeviceStatusView status={AI_OFF} variant="settings" />);
    await user.click(screen.getByRole('button', { name: 'Open Apple Intelligence settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('System Settings did not open: Launch Services refused the URL');
  });

  it('lists the ways out while the model cannot answer — and not when it can, or when the button is the way', () => {
    for (const status of [DOWNLOADING, INTEL]) {
      const view = render(<OnDeviceStatusView status={status} variant="askOff" />);
      const ways = screen.getByRole('list', { name: 'Other ways to an answer' });
      expect(ways).toHaveTextContent('Add an API key');
      expect(ways).toHaveTextContent('Use a model on this Mac');
      expect(ways).toHaveTextContent('Or skip it');
      view.unmount();
    }
    for (const status of [AVAILABLE, AI_OFF]) {
      const view = render(<OnDeviceStatusView status={status} variant="askOff" />);
      expect(screen.queryByRole('list', { name: 'Other ways to an answer' })).toBeNull();
      view.unmount();
    }
  });
});

/**
 * A screen that reads the state and draws it, as Settings does for the Tour and its Ask section and
 * Ask's off card does for itself: `useOnDeviceStatus`'s read, drawn by `OnDeviceReadView`.
 */
function Panel({ variant }: { readonly variant: 'tour' | 'settings' }) {
  return <OnDeviceReadView read={useOnDeviceStatus()} variant={variant} />;
}

describe('the state as it stands now, read and drawn', () => {
  it('reads it without taking the notice, and follows ai:on-device-changed without asking again', async () => {
    fake.onDevice = DOWNLOADING;
    fake.onDeviceNotice = NOTICE;
    render(<Panel variant="tour" />);
    expect(await screen.findByText("Apple's model is downloading")).toBeInTheDocument();
    expect(callsTo('ask_on_device_status').map((call) => call.args)).toEqual([{ takeNotice: false }]);
    // The notice is the hub's; a screen that only draws the state must not spend it.
    expect(fake.onDeviceNotice).toBe(NOTICE);

    act(() => emitMock('ai:on-device-changed', AVAILABLE));
    expect(await screen.findByText('Ask is on, answered on this Mac')).toBeInTheDocument();
    expect(callsTo('ask_on_device_status')).toHaveLength(1);
  });

  it('reads it again when the panel is shown — Apple Intelligence is switched on out of Dibs’s sight', async () => {
    fake.onDevice = AI_OFF;
    render(<Panel variant="settings" />);
    expect(await screen.findByText('Apple Intelligence is off')).toBeInTheDocument();

    fake.onDevice = AVAILABLE;
    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    expect(await screen.findByText('Ask is on, answered on this Mac')).toBeInTheDocument();
  });

  it('draws nothing while the state is not yet known, and the state once it is', async () => {
    // Not a guess before Rust has answered: the old `null` meant this, and "unreadable" too.
    fake.onDevice = AI_OFF;
    const release = holdCommand('ask_on_device_status');
    const view = render(<Panel variant="settings" />);
    await waitFor(() => expect(callsTo('ask_on_device_status')).toHaveLength(1));
    await act(async () => {});
    expect(view.container).toBeEmptyDOMElement();

    await act(async () => release());
    expect(await screen.findByText('Apple Intelligence is off')).toBeInTheDocument();
  });

  it('says it could not read the state when the read fails, rather than drawing nothing for good', async () => {
    // The premise this replaces — "a binary without the command draws nothing rather than a guess"
    // — was about an older binary, which a pre-release app does not have (AGENTS.md §0). What is
    // left is a read that fails, and nothing was the wrong answer to it: `null` meant "not yet"
    // too, so Ask's off card could not tell a failure from a wait, and holding the card for the
    // state would have held it forever (after-0.5.1 item 8). The failure is said, not guessed past.
    fake.failures.set('ask_on_device_status', 'the bridge to Rust is gone');
    render(<Panel variant="settings" />);
    const region = await screen.findByRole('region', { name: 'Apple on-device model' });
    expect(region).toHaveAttribute('data-state', 'unreadable');
    expect(region).toHaveTextContent(UNREADABLE_TITLE);
    expect(region).toHaveTextContent('the bridge to Rust is gone');
    // No state is claimed: none of Rust's headlines, no button, no ways out.
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('draws the state when a later read answers, after one that could not', async () => {
    // "For good", the old hook's word for a failed read, would leave the failure up after the
    // command answers — on a show, Apple Intelligence switched on meanwhile, and still "could not".
    fake.failures.set('ask_on_device_status', 'the bridge to Rust is gone');
    render(<Panel variant="settings" />);
    expect(await screen.findByText(UNREADABLE_TITLE)).toBeInTheDocument();

    fake.failures.delete('ask_on_device_status');
    fake.onDevice = AVAILABLE;
    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    expect(await screen.findByText('Ask is on, answered on this Mac')).toBeInTheDocument();
    expect(screen.queryByText(UNREADABLE_TITLE)).toBeNull();
  });

  it('keeps the state it knows when a later read fails', async () => {
    // A read on a show that fails says nothing new about the model, so it must not take away the
    // state a screen already drew — nor swap it for a failure the user can do nothing with.
    fake.onDevice = AI_OFF;
    render(<Panel variant="settings" />);
    expect(await screen.findByText('Apple Intelligence is off')).toBeInTheDocument();

    fake.failures.set('ask_on_device_status', 'the bridge to Rust is gone');
    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    await waitFor(() => expect(callsTo('ask_on_device_status')).toHaveLength(2));
    await act(async () => {});
    expect(screen.getByText('Apple Intelligence is off')).toBeInTheDocument();
    expect(screen.queryByText(UNREADABLE_TITLE)).toBeNull();
  });

  it('is on Ask’s off card, which still reaches no provider', async () => {
    // The one read the card makes is this one: no provider, no network, no key.
    fake.onDevice = AI_OFF;
    render(<AskOff question={null} onTurnOn={() => {}} />);
    expect(await screen.findByText('Apple Intelligence is off')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Apple Intelligence settings' })).toBeInTheDocument();
    expect(fake.calls.map((call) => call.cmd)).toEqual(['ask_on_device_status']);
  });
});

describe('AskOff — the switch is drawn where it stays (after-0.5.1 item 8)', () => {
  const turnOn = () => screen.queryByRole('button', { name: 'Turn on Ask AI' });

  it('is held until the model’s state is known, so nothing is ever inserted above the switch', async () => {
    // Item 8: the card was drawn as soon as `get_settings` answered, and `ask_on_device_status`'s
    // answer then put Apple's model's state — about 120 px of it — above "Turn on Ask AI". The
    // release gate's screenshot suite lost a click to it: the pointerdown on the button, the
    // mouseup on the panel drawn under it, and Ask stayed off. So: every frame that draws the
    // switch draws the same thing above it, and the model's state is in it from the first.
    fake.onDevice = AI_OFF;
    const release = holdCommand('ask_on_device_status');
    render(<AskOff question="why is the sky blue" onTurnOn={() => {}} />);
    const card = screen.getByRole('region', { name: 'Ask AI is off' });
    await waitFor(() => expect(callsTo('ask_on_device_status')).toHaveLength(1));
    await act(async () => {});
    expect(card).toHaveAttribute('aria-busy', 'true');
    expect(card).toBeEmptyDOMElement();

    const above: string[] = [];
    const look = () => {
      const button = turnOn();
      if (button !== null) above.push(textAbove(card, button));
    };
    const frames = new MutationObserver(look);
    frames.observe(card, { childList: true, subtree: true, characterData: true, attributes: true });
    await act(async () => release());
    await screen.findByRole('button', { name: 'Turn on Ask AI' });
    await act(async () => {});
    frames.disconnect();
    look();

    expect(above.length).toBeGreaterThan(1);
    expect(new Set(above).size).toBe(1);
    expect(above[0]).toContain('Apple Intelligence is off');
    expect(above[0]).toContain('why is the sky blue');
    expect(card).not.toHaveAttribute('aria-busy');
  });

  it('can take the keyboard while it is held, because the hub puts it there on the way in', async () => {
    // `focusAsk` (the hub) focuses the card's section the moment Ask opens, which is before the
    // state has answered. A held card that rendered nothing at all would leave the keyboard nowhere,
    // and ⎋ and ⇥ with it.
    fake.onDevice = AI_OFF;
    const release = holdCommand('ask_on_device_status');
    render(<AskOff question={null} onTurnOn={() => {}} />);
    const card = screen.getByRole('region', { name: 'Ask AI is off' });
    card.focus();
    expect(document.activeElement).toBe(card);

    await act(async () => release());
    await screen.findByRole('button', { name: 'Turn on Ask AI' });
    expect(document.activeElement).toBe(card);
  });

  it('is drawn when the state cannot be read, saying so above the switch, rather than held for good', async () => {
    // AGENTS.md §1.1: a card held for an answer that never comes is a switch that is not there.
    // What it draws instead is true: the card's own words, and that the model's state is unknown.
    fake.failures.set('ask_on_device_status', 'the bridge to Rust is gone');
    render(<AskOff question={null} onTurnOn={() => {}} />);
    const button = await screen.findByRole('button', { name: 'Turn on Ask AI' });
    const card = screen.getByRole('region', { name: 'Ask AI is off' });
    const state = within(card).getByRole('region', { name: 'Apple on-device model' });
    expect(state).toHaveAttribute('data-state', 'unreadable');
    expect(state).toHaveTextContent('the bridge to Rust is gone');
    expect(state.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card).not.toHaveAttribute('aria-busy');
  });
});

describe('useOnDeviceNotice — the hub’s one-time notice', () => {
  function Hub({ notify, covered = false }: { notify: (message: string) => void; covered?: boolean }) {
    useOnDeviceNotice(notify, covered);
    return null;
  }

  it('is not taken while a pane covers the hub, and is taken — and said — once the pane is closed (#6b)', async () => {
    // The bug hunt's #6b: the toast is drawn under Settings or the Tour (`.dibs-hub-settingspane` sits
    // above it), so a notice taken then was marked shown at Rust and seen by nobody.
    fake.onDevice = AVAILABLE;
    fake.onDeviceNotice = NOTICE;
    const notify = vi.fn();
    const view = render(<Hub notify={notify} covered />);
    await act(async () => {});
    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    await act(async () => {});
    expect(callsTo('ask_on_device_status').filter((call) => call.args.takeNotice === true)).toEqual([]);
    expect(notify).not.toHaveBeenCalled();

    view.rerender(<Hub notify={notify} covered={false} />);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(NOTICE, noticeDurationMs(NOTICE)));
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('drops the cached catalogue when the model comes or goes, so Ask lists it as it is now', async () => {
    // A nit of the bug hunt: the two-minute cache went on listing Apple's model as it was.
    fake.onDevice = AVAILABLE;
    fake.settings['ai.enabled'] = true;
    render(<Hub notify={vi.fn()} />);
    await act(async () => {});
    invalidateProviderCatalogue();
    await loadProviderCatalogue();
    await loadProviderCatalogue();
    expect(callsTo('list_ai_providers')).toHaveLength(1);
    act(() => emitMock('ai:on-device-changed', AVAILABLE));
    await loadProviderCatalogue();
    expect(callsTo('list_ai_providers')).toHaveLength(2);
  });

  it('asks Rust to look at the model the moment Ask is switched on', async () => {
    // A nit of the bug hunt: for up to the watch's 30 seconds after the user turned Ask on, with no
    // provider chosen, Ask named the shipped provider's missing key; a look now chooses Apple.
    fake.onDevice = AVAILABLE;
    render(<Hub notify={vi.fn()} />);
    await act(async () => {});
    act(() => emitMock('settings:changed', { key: 'ai.enabled', value: true }));
    await waitFor(() => expect(callsTo('ask_on_device_status').map((call) => call.args)).toEqual([{ takeNotice: false }]));
    // Switched off, nothing is asked.
    act(() => emitMock('settings:changed', { key: 'ai.enabled', value: false }));
    await act(async () => {});
    expect(callsTo('ask_on_device_status')).toHaveLength(1);
  });

  it('takes it on a show and says it once; a second show finds none', async () => {
    fake.onDevice = AVAILABLE;
    fake.onDeviceNotice = NOTICE;
    const notify = vi.fn();
    render(<Hub notify={notify} />);
    await act(async () => {});
    // A mount is not a show: the panel is created hidden and kept warm.
    expect(callsTo('ask_on_device_status')).toEqual([]);

    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    // With a stay long enough to read it: it comes once, ever.
    await waitFor(() => expect(notify).toHaveBeenCalledWith(NOTICE, noticeDurationMs(NOTICE)));
    expect(noticeDurationMs(NOTICE)).toBeGreaterThan(2_500);

    act(() => emitMock('surface:hidden', { surface: 'clipboard' }));
    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    await waitFor(() => expect(callsTo('ask_on_device_status')).toHaveLength(2));
    await act(async () => {});
    expect(notify).toHaveBeenCalledTimes(1);
    expect(callsTo('ask_on_device_status').map((call) => call.args)).toEqual([{ takeNotice: true }, { takeNotice: true }]);
  });

  it('takes it when Ask turns itself on while the panel is up, and not while it is hidden', async () => {
    fake.onDevice = { ...AVAILABLE };
    const notify = vi.fn();
    render(<Hub notify={notify} />);
    await act(async () => {});

    // Hidden (never shown): a change heard now must not spend the notice on nobody.
    fake.onDeviceNotice = NOTICE;
    act(() => emitMock('ai:on-device-changed', AVAILABLE));
    await act(async () => {});
    expect(callsTo('ask_on_device_status')).toEqual([]);

    act(() => emitMock('surface:shown', { surface: 'clipboard' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(NOTICE, noticeDurationMs(NOTICE)));
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
