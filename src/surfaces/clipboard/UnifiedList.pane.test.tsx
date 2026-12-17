/**
 * A bounded section of the `UnifiedList` (All's Kept pane), from outside.
 *
 * The anti-goals are the specification: a pane never grows past its budget (a scroll trap in
 * reverse: Kept eating the whole list), a collapse always leaves a header and a count on screen,
 * and the cursor is never on a row nobody can see.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import type { Clip } from '@dibs/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_VIEWPORT, UnifiedList, WINDOW_FROM, slotsHidden } from './UnifiedList';
import type { Section } from './rows';
import { makeClip } from './testing';
import { textMetrics } from './textMetrics';

const ROW = textMetrics(13).rowHeight;

/*
 * The stylesheet, read as source, for what jsdom cannot lay out (`syncCss.test.ts`'s route: the
 * specifier is typed `string` and `process` declared, because this tsconfig has no `@types/node`).
 * Comments are stripped first, so prose quoting a declaration cannot pass for the declaration.
 */
declare const process: { cwd(): string };
const NODE_FS: string = 'node:fs';
const { readFileSync } = (await import(NODE_FS)) as { readFileSync(path: string, encoding: string): string };
const CSS = readFileSync(`${process.cwd()}/src/surfaces/clipboard/clipboard.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
// A positive control on the read: an empty string would make every assertion over it vacuous.
if (!CSS.includes('.dibs-hub-pane')) throw new Error(`clipboard.css did not read: ${CSS.length} bytes`);

/** Every innermost rule in the sheet, `@media` blocks' included: its selector list and its declarations. */
function rules(): { readonly selector: string; readonly declarations: Record<string, string> }[] {
  return [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => {
    const declarations: Record<string, string> = {};
    for (const decl of m[2]!.split(';')) {
      const at = decl.indexOf(':');
      if (at > 0) declarations[decl.slice(0, at).trim()] = decl.slice(at + 1).trim();
    }
    return { selector: m[1]!.trim(), declarations };
  });
}

function keptSection(n: number, over: Partial<NonNullable<Section['pane']>> = {}, collapsed = false): Section {
  const clips: Clip[] = Array.from({ length: collapsed ? 0 : n }, (_, i) => makeClip({ id: `k${i}`, previewText: `kept ${i}` }));
  return {
    id: 'kept',
    title: 'Kept',
    rows: clips.map((clip) => ({ type: 'clip' as const, id: clip.id, ranked: { clip, spans: [], labelSpans: [] } })),
    pane: { maxRows: 2, collapsed, count: n, ...over },
  };
}

function draw(sections: readonly Section[], selectedIndex = 0, onTogglePane = vi.fn()) {
  const view = render(
    <UnifiedList
      sections={sections}
      selectedIndex={selectedIndex}
      rowHeight={ROW}
      onSelect={() => {}}
      onActivate={() => {}}
      onTogglePane={onTogglePane}
      renderClip={(clip) => <span>{clip.previewText}</span>}
    />,
  );
  return { ...view, onTogglePane };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a bounded section', () => {
  // Regression: Kept drew every kept clip in flow, so ten of them pushed the history off screen.
  it('a_pane_is_never_taller_than_its_budget', () => {
    const { container } = draw([keptSection(10)]);
    const pane = container.querySelector<HTMLElement>('.dibs-hub-pane')!;
    expect(pane.style.maxHeight).toBe(`${ROW * 2}px`);
    expect(pane).toHaveAttribute('role', 'group');
  });

  // Regression: a pane shorter than its budget must not reserve empty space.
  it('a_pane_with_fewer_rows_than_its_budget_is_only_as_tall_as_its_rows', () => {
    const { container } = draw([keptSection(1)]);
    expect(container.querySelector<HTMLElement>('.dibs-hub-pane')!.style.maxHeight).toBe(`${ROW}px`);
  });

  // Regression: a header that does not say how many are kept, or cannot be clicked, leaves a
  // bounded pane that hides most of its contents with no way to see them all.
  it('the_header_names_the_count_and_toggles', () => {
    const section = keptSection(10);
    const { onTogglePane } = draw([section]);
    const button = screen.getByRole('button', { name: /Kept/ });
    expect(button).toHaveTextContent('10');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(button);
    expect(onTogglePane).toHaveBeenCalledWith(section);
  });

  // Regression (final review M5): a double-click is two clicks, and each toggled — Kept folded and
  // opened again, and the setting was written twice. Rows answer only the first click of a run
  // (`detail` 1); the header now does too, while the keyboard's press (`detail` 0) still counts.
  it('a_double_click_on_the_header_folds_it_once', () => {
    const { onTogglePane } = draw([keptSection(10)]);
    const button = screen.getByRole('button', { name: /Kept/ });
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 2 });
    expect(onTogglePane).toHaveBeenCalledTimes(1);
    fireEvent.click(button, { detail: 0 });
    expect(onTogglePane).toHaveBeenCalledTimes(2);
  });

  // Regression: a collapse that removed the header too would leave no way to open it again.
  it('a_collapsed_pane_still_draws_its_header', () => {
    const { container } = draw([keptSection(10, {}, true)]);
    const button = screen.getByRole('button', { name: /Kept/ });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveTextContent('10');
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);
  });

  // Regression: the cursor walking below the pane's fold, so ↵ acted on a row nobody could see.
  it('a_selected_row_below_the_fold_is_scrolled_into_view', () => {
    const spy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: spy });
    try {
      const { container } = draw([keptSection(10)], 7);
      const row = container.querySelectorAll('[role="option"]')[7];
      expect(spy).toHaveBeenCalledWith({ block: 'nearest' });
      expect(spy.mock.contexts).toContain(row);
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
    }
  });

  // Regression: pixels map to rows by `rowHeight`, but a pane holds N rows in `maxRows` of height,
  // so every row after it sat N - maxRows flat indices below where its pixels are. Past OVERSCAN
  // hidden rows the bottom of the viewport was blank stand-ins until the cursor reached them.
  it('a_tail_row_in_view_after_a_long_pane_is_drawn_not_stood_in_for', () => {
    const tail = Array.from({ length: WINDOW_FROM + 50 }, (_, i) => makeClip({ id: `t${i}`, previewText: `tail ${i}` }));
    const recent: Section = {
      id: 'clips',
      title: 'Recent',
      rows: tail.map((clip) => ({ type: 'clip' as const, id: clip.id, ranked: { clip, spans: [], labelSpans: [] } })),
    };
    const { container } = draw([keptSection(20), recent], 0);
    // jsdom measures nothing, so the list assumes its fallback viewport; a row inside it, by pixels.
    const inView = Math.floor((FALLBACK_VIEWPORT - 1) / ROW) - 3;
    expect(screen.queryByText(`tail ${inView}`)).not.toBeNull();
    // A bounded pane is never windowed: all twenty of its rows are mounted.
    expect(container.querySelectorAll('.dibs-hub-pane [role="option"]')).toHaveLength(20);
  });

  // Regression: the same arithmetic, pure — a pane's hidden rows are no part of the scroll height.
  it('hidden_pane_rows_are_subtracted_from_the_slots_of_every_section_after_them', () => {
    const sections = [keptSection(20), { id: 'clips', title: 'Recent', rows: [] } as Section];
    expect(slotsHidden(sections)).toEqual([0, 18]);
    // And a pane inside its budget hides none: it is as tall as its rows, so every row is a slot.
    expect(slotsHidden([keptSection(1), sections[1]!])).toEqual([0, 0]);
  });
});

describe("the pane's stylesheet", () => {
  // Regression (final review I1): `.dibs-hub-pane .dibs-hub-row { scroll-margin-top: 0 }`. A scroll
  // margin applies in every scroll container `scrollIntoView` scrolls, the list as well as the pane,
  // so with the list scrolled down Recent, ↑ into Kept brought each kept row to the list's very top
  // with 25 of its 30px under the stuck "Kept" header (measured in Chromium). The list's own margin,
  // the header's height, is the one every row it scrolls to must keep, a kept row included.
  it('a_kept_row_scrolled_to_keeps_the_header_height_margin_so_the_stuck_header_cannot_cover_it', () => {
    const margins = rules().flatMap(({ selector, declarations }) =>
      /dibs-hub-(row|pane)/.test(selector)
        ? Object.entries(declarations)
            .filter(([property]) => property.startsWith('scroll-margin'))
            .map(([property, value]) => ({ selector, property, value }))
        : [],
    );
    expect(margins).toEqual([
      { selector: '.dibs-hub-unified .dibs-hub-row', property: 'scroll-margin-top', value: 'var(--dibs-hub-header-h)' },
    ]);
  });

  // Regression (final review M3): `font-family: inherit` alone left the browser's own button font
  // on Kept's header, its `line-height: normal` included, so the header stopped inheriting what
  // every other header (a <div>) inherits. Measured with a line-height on the list: "Recent" 23.4px,
  // `--dibs-hub-header-h` exactly, and "Kept" 21px, a header the rows' scroll margin no longer matches.
  it('kept_s_header_inherits_the_whole_font_as_every_other_header_does', () => {
    const header = rules().filter(({ selector }) => selector === '.dibs-hub-pane-header');
    expect(header.map((rule) => rule.declarations.font)).toEqual(['inherit']);
    // And the group header's size and weight come after it in the sheet, so the shorthand, which
    // resets both, does not undo them.
    const at = (selector: string) => rules().findIndex((rule) => rule.selector === selector);
    expect(at('.dibs-hub-pane-header')).toBeGreaterThanOrEqual(0);
    expect(at('.dibs-hub-pane-header')).toBeLessThan(at('.dibs-hub-groupheader'));
  });
});
