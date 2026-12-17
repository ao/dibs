/**
 * Apple's on-device model's state, wherever it is shown: under Ask AI's switch on the tour's first-run
 * card (`FirstRunChoices`; the tour's Ask step when no card is drawn), the top of Settings › Ask, and
 * Ask's off card. One component, so the three cannot say three different things.
 *
 * The headline and the sentence are Rust's (`ask_on_device_status`), drawn as sent: the state is
 * Rust's to know — Apple Intelligence's switch, the model's download, the Mac it runs on — and so
 * are its words. What this adds:
 *
 * - **"Open Apple Intelligence settings"**, when Rust says it can help (`canOpenSettings`: Apple
 *   silicon and macOS 26 with the switch off). It opens System Settings at Apple Intelligence &
 *   Siri (`ask_open_settings_pane`), and a refusal is said under it rather than swallowed (§1.1).
 * - **The ways out** while the model cannot answer — your own key, a local model, or skipping
 *   Ask — as where to go rather than as buttons none of the three hosts could honour (`onDevice.ts`).
 *
 * Before the state is known it draws nothing; when it could not be read it says so, in the same
 * place and under the same name, and claims no state (`OnDeviceReadView`).
 *
 * ## Held until it is known
 *
 * The state answers after the screen around it is drawn, and it is about 120 px of panel. Drawn into
 * a screen already up, it pushed down every control under it while a pointer was on its way to one
 * (after-0.5.1 item 8: "Turn on Ask AI" on Ask's off card, then the same jump in the Tour and in
 * Settings › Ask). So each of the three draws its screen inside [`OnDeviceHold`], which draws nothing
 * in it until the state is known and then all of it in one frame, with every control where it stays.
 * The state is read once per window that shows it (`useOnDeviceStatus`: Ask's off card for itself,
 * Settings for the Tour and its Ask section), and that one read is handed to the hold and to every
 * panel under it, so a panel and its hold cannot disagree about whether the state has answered.
 *
 * It never shows the one-time notice: that is the hub's alone (`useOnDeviceNotice`).
 */
import { type ComponentPropsWithoutRef, useState } from 'react';
import { askOpenSettingsPane, errorMessage } from './askIpc';
import { UNREADABLE_TITLE, waysOut } from './onDevice';
import type { OnDeviceStatus } from './types';
import type { OnDeviceRead } from './useOnDeviceStatus';
import './onDevice.css';

export interface OnDeviceStatusViewProps {
  readonly status: OnDeviceStatus;
  /** Which screen it is on — a styling hook, and the name a test or a capture can find it by. */
  readonly variant: 'tour' | 'settings' | 'askOff';
}

export function OnDeviceStatusView({ status, variant }: OnDeviceStatusViewProps) {
  const [refused, setRefused] = useState<string | null>(null);
  const ways = waysOut(status);
  return (
    <section
      className="dibs-ondevice"
      data-variant={variant}
      data-state={status.state}
      data-reason={status.reason ?? undefined}
      aria-label="Apple on-device model"
    >
      <p className="dibs-ondevice-title">{status.title}</p>
      {status.detail.trim() !== '' && <p className="dibs-ondevice-detail">{status.detail}</p>}
      {status.canOpenSettings && (
        <button
          type="button"
          className="dibs-ondevice-action"
          onClick={() => {
            setRefused(null);
            askOpenSettingsPane('appleIntelligence').catch((err: unknown) =>
              setRefused(`System Settings did not open: ${errorMessage(err)}`),
            );
          }}
        >
          Open Apple Intelligence settings
        </button>
      )}
      {refused !== null && (
        <p className="dibs-ondevice-error" role="alert">
          {refused}
        </p>
      )}
      {ways.length > 0 && (
        <ul className="dibs-ondevice-ways" aria-label="Other ways to an answer">
          {ways.map((way) => (
            <li key={way.id} className="dibs-ondevice-way" data-way={way.id}>
              <b>{way.title}</b> — {way.where}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * What a read of the state draws: nothing while it is pending, the state once known, and the
 * failure when it could not be read — from the read its host holds its screen on (`OnDeviceHold`).
 */
export function OnDeviceReadView({
  read,
  variant,
}: {
  readonly read: OnDeviceRead;
  readonly variant: OnDeviceStatusViewProps['variant'];
}) {
  if (read.kind === 'pending') return null;
  if (read.kind === 'known') return <OnDeviceStatusView status={read.status} variant={variant} />;
  return (
    <section className="dibs-ondevice" data-variant={variant} data-state="unreadable" aria-label="Apple on-device model">
      <p className="dibs-ondevice-title">{UNREADABLE_TITLE}</p>
      <p className="dibs-ondevice-detail">{read.error}</p>
    </section>
  );
}

/**
 * A screen held until Apple's model's state is known (the module comment): the section is drawn,
 * empty, `aria-busy` and transparent (`onDevice.css`) while `read` is pending, and its contents in
 * one frame once it is not. Known or unreadable, it holds nothing: a screen held for an answer that
 * never comes is a switch that is not there (AGENTS.md §1.1).
 *
 * The host's own section, its props passed through, rather than a wrapper inside it: an empty
 * tinted frame drawn while its contents wait would grow into the card when they arrived, and Ask's
 * off card has to be there to take the keyboard the hub hands it on the way in (`AskOff`).
 */
export function OnDeviceHold({
  read,
  children,
  ...section
}: ComponentPropsWithoutRef<'section'> & { readonly read: OnDeviceRead }) {
  const held = read.kind === 'pending';
  return (
    <section {...section} data-ondevice-hold="" aria-busy={held || undefined}>
      {held ? null : children}
    </section>
  );
}
