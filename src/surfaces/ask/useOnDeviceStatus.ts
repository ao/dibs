/**
 * Apple's on-device model's state, as the screens that show it read it (`ask_on_device_status`),
 * and the one-time notice that Ask turned itself on.
 *
 * ## Read when it can have changed
 *
 * On mount; on `ai:on-device-changed`, which Rust sends when availability flips or Dibs turned
 * Ask on by itself (its payload is the status, so nothing is re-asked); on every show of the
 * panel, because Apple Intelligence is switched on in System Settings, out of Dibs's sight, and
 * the panel is hidden rather than unmounted; and on a write of `ai.enabled` or `ai.defaultProvider`,
 * which change Rust's words and announce nothing else (the first-run card's panel sits under the
 * switch, and stays mounted while it moves). And the moment Ask is switched on (`settings:changed`):
 * Rust looks at the model when asked, and chooses Apple for a user who never chose a provider then,
 * rather than at its watch's next look half a minute later — meanwhile Ask named the shipped
 * provider's missing key.
 *
 * ## The notice is the hub's, and is taken only where it can be seen
 *
 * Rust hands the "Ask is on now, answered on this Mac…" sentence over **once ever**, to the first
 * caller that asks with `takeNotice: true` — so only the hub asks ([`useOnDeviceNotice`]), and only
 * while the panel is on screen: on its own show, and on a change it hears while shown. Taken while
 * hidden it would be spent on a toast nobody saw, and the show clears toasts besides
 * (`ClipboardSurface`'s `surface:shown`), which is why a show takes it after that reset rather
 * than before. The tour and Settings never ask for it, so a notice cannot be drawn twice: no
 * repeated banners, the owner's "never nag".
 *
 * **Nor while a pane covers the hub** (the bug hunt's #6b): Settings, the Tour and Permissions sit
 * over the hub's toast (`.dibs-hub-settingspane` above `.dibs-toast`), so a notice taken then is marked
 * shown at Rust and seen by nobody. It is taken once the pane closes, the panel still up.
 *
 * And a change heard here drops the cached provider catalogue (`providerCatalogue.ts`): Apple's
 * model listed as unavailable, or not at all, for the two minutes it lives otherwise.
 *
 * ## Not yet, known, or unreadable — three answers, not one `null`
 *
 * [`useOnDeviceStatus`] says which (`OnDeviceRead`). It used to answer `null` for both "not yet"
 * and "could not be read", so a screen could not wait for the state without risking waiting for
 * ever — and Ask's off card, which drew its switch first and the state above it after, moved the
 * switch about 120 px under the pointer (after-0.5.1 item 8), as the Tour's first-run card and
 * Settings › Ask moved theirs. Now each of the three is held while the state is pending
 * (`OnDeviceHold`), and a failed read is said in the panel's place rather than drawn as nothing.
 */
import { useEffect, useRef, useState } from 'react';
import { onDibsEvent } from '../../ipc/events';
import { askOnDeviceStatus, errorMessage } from './askIpc';
import { invalidateProviderCatalogue } from './providerCatalogue';
import { noticeDurationMs } from './onDevice';
import type { OnDeviceStatus } from './types';

/** A status worth drawing: Rust's words are there. */
function drawable(status: unknown): status is OnDeviceStatus {
  return (
    typeof status === 'object' &&
    status !== null &&
    typeof (status as OnDeviceStatus).title === 'string' &&
    typeof (status as OnDeviceStatus).state === 'string'
  );
}

/** Subscribe to several events at once; the returned function unsubscribes all of them. */
function listen(subscriptions: Promise<() => void>[]): () => void {
  let disposed = false;
  const offs: (() => void)[] = [];
  for (const pending of subscriptions) {
    void pending.then((off) => (disposed ? off() : offs.push(off)));
  }
  return () => {
    disposed = true;
    for (const off of offs) off();
  };
}

/**
 * What a screen knows of the model's state.
 *
 * - `pending`: nothing has answered yet. Draw nothing in its place, or hold what would move when it
 *   arrives (`AskOff`).
 * - `known`: Rust's answer, or the newest `ai:on-device-changed`.
 * - `unreadable`: the read failed before anything was known, with the failure as it came. Draw that
 *   rather than a guess — and do not wait for it, since nothing more may come.
 */
export type OnDeviceRead =
  | { readonly kind: 'pending' }
  | { readonly kind: 'known'; readonly status: OnDeviceStatus }
  | { readonly kind: 'unreadable'; readonly error: string };

const PENDING: OnDeviceRead = { kind: 'pending' };

/**
 * The state as it stands now, kept current — see the module comment for when it is read again.
 *
 * A read that fails once a state is known keeps that state: the failure says nothing new about the
 * model, and a panel that swapped what it knew for "could not read" would be a step backwards on a
 * show. One that fails before anything is known is `unreadable`, until a later read or event answers.
 */
export function useOnDeviceStatus(): OnDeviceRead {
  const [read, setRead] = useState<OnDeviceRead>(PENDING);
  useEffect(() => {
    let alive = true;
    /** The newest read, so an answer overtaken by a later one is dropped. */
    let reads = 0;
    const failed = (error: string) =>
      setRead((was) => (was.kind === 'known' ? was : { kind: 'unreadable', error }));
    const read = () => {
      reads += 1;
      const mine = reads;
      askOnDeviceStatus(false).then(
        (answered) => {
          if (!alive || mine !== reads) return;
          if (drawable(answered)) setRead({ kind: 'known', status: { ...answered, notice: null } });
          else failed('ask_on_device_status answered without a state.');
        },
        (err: unknown) => {
          if (alive && mine === reads) failed(errorMessage(err));
        },
      );
    };
    read();
    const stop = listen([
      onDibsEvent('ai:on-device-changed', (payload) => {
        if (!drawable(payload)) return;
        reads += 1;
        setRead({ kind: 'known', status: { ...payload, notice: null } });
      }),
      onDibsEvent('surface:shown', (payload) => {
        if (payload.surface === 'clipboard') read();
      }),
      // Rust's headline depends on the switch and the provider — "Ask is on, answered on this
      // Mac", or "…turns on by itself", which is false once the user has set the switch — and a
      // user's write announces nothing else. Read again after it (`settings:changed` comes after
      // the write), so the panel under the first-run card's Ask AI switch never contradicts it.
      onDibsEvent('settings:changed', ({ key }) => {
        if (key === 'ai.enabled' || key === 'ai.defaultProvider') read();
      }),
    ]);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  return read;
}

/**
 * The hub's half: take the one-time notice when the panel is shown, or when Ask turns itself on
 * while it is, and hand it to `notify` with how long it must stay to be read (`noticeDurationMs`)
 * — see the module comment.
 */
export function useOnDeviceNotice(notify: (message: string, durationMs: number) => void, covered = false): void {
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  /** Take the notice now, if the panel is up and uncovered — the pane closing calls it. */
  const takeNow = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    /** Whether the panel is on screen, by its own two events. Unknown — so not — until the first show. */
    let shown = false;
    /** A notice that arrived as the panel went away: spent at Rust, so kept for the next show. */
    let held: string | null = null;
    /** A take put off because a pane covered the hub. */
    let deferred = false;
    // A turn of the event loop later, so a show's own reset of the toast (the hub's
    // `surface:shown`, which may run after this listener) cannot clear it the moment it is drawn.
    const say = (message: string) =>
      setTimeout(() => {
        if (alive) notifyRef.current(message, noticeDurationMs(message));
      }, 0);
    const take = () => {
      if (coveredRef.current) {
        deferred = true;
        return;
      }
      deferred = false;
      askOnDeviceStatus(true).then(
        (status) => {
          if (!alive || !drawable(status) || typeof status.notice !== 'string' || status.notice.trim() === '') return;
          if (shown && !coveredRef.current) say(status.notice);
          else held = status.notice;
        },
        () => {},
      );
    };
    takeNow.current = () => {
      if (!shown || coveredRef.current) return;
      if (held !== null) {
        say(held);
        held = null;
      }
      if (deferred) take();
    };
    const stop = listen([
      onDibsEvent('surface:shown', (payload) => {
        if (payload.surface !== 'clipboard') return;
        shown = true;
        if (held !== null && !coveredRef.current) {
          say(held);
          held = null;
        }
        take();
      }),
      onDibsEvent('surface:hidden', (payload) => {
        if (payload.surface === 'clipboard') shown = false;
      }),
      onDibsEvent('ai:on-device-changed', (payload) => {
        invalidateProviderCatalogue();
        if (shown && drawable(payload) && payload.askOn) take();
      }),
      onDibsEvent('settings:changed', ({ key, value }) => {
        // Ask switched on: Rust looks at the model now (the module comment), and chooses Apple
        // for a user who never chose a provider.
        if (key === 'ai.enabled' && value === true) askOnDeviceStatus(false).catch(() => {});
      }),
    ]);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  // The pane over the hub closed: a notice put off for it is taken now.
  useEffect(() => {
    if (!covered) takeNow.current();
  }, [covered]);
}
