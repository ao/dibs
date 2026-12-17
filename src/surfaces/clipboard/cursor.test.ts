import { describe, expect, it } from 'vitest';
import { cursorAfterRebuild } from './cursor';

describe('cursorAfterRebuild', () => {
  it('follows the row the user took the cursor to when a row lands above it', () => {
    // The reported shape: row 3 selected, a copy lands on top, ↵ pasted the clip above it.
    const mark = { key: 'three', search: 'q', at: 2, moved: true };
    expect(cursorAfterRebuild(mark, 'q', ['new', 'one', 'two', 'three'], 2)).toBe(3);
  });

  it('follows a row the user brought the cursor back to at the top', () => {
    // Deciding by the index could not tell this from "never moved": ↑ back to row 0, a copy
    // lands, and ↵ pasted the new clip instead of the one the user had gone back for.
    const mark = { key: 'one', search: 'q', at: 0, moved: true };
    expect(cursorAfterRebuild(mark, 'q', ['new', 'one', 'two'], 0)).toBe(1);
  });

  it('leaves a cursor nobody moved at the top, so a latched row that moves there is chosen', () => {
    const mark = { key: 'clip', search: 'sla', at: 0, moved: false };
    expect(cursorAfterRebuild(mark, 'sla', ['app.slack', 'clip'], 0)).toBe(0);
  });

  it('starts a cursor nobody moved where the answer says the list starts', () => {
    // An answer row that is not a strong match sits above the list without taking the cursor:
    // the answer starts at row 1 (`answerTakesTheCursor`), for a new search and a rebuild alike.
    const still = { key: 'calc:3pm pst', search: '3pm pst', at: 0, moved: false };
    expect(cursorAfterRebuild(still, '3pm pst', ['calc:3pm pst', 'clip:c2'], 0, 1)).toBe(1);
    expect(cursorAfterRebuild(null, '3pm pst', ['calc:3pm pst', 'clip:c2'], 0, 1)).toBe(1);
    expect(cursorAfterRebuild(still, '3pm', ['calc:3pm pst', 'clip:c2'], 0, 1)).toBe(1);
    // A cursor the user moved is followed, whatever the answer says.
    const chosen = { key: 'calc:3pm pst', search: '3pm pst', at: 0, moved: true };
    expect(cursorAfterRebuild(chosen, '3pm pst', ['calc:3pm pst', 'clip:c2'], 0, 1)).toBe(0);
    // And a list of one row has nowhere else to start.
    expect(cursorAfterRebuild(still, '3pm pst', ['calc:3pm pst'], 0, 1)).toBe(0);
  });

  it('puts the cursor at the top of a new search, whatever the index says', () => {
    // The reset that also says so may not have landed in the same pass.
    const mark = { key: 'gamma', search: '', at: 2, moved: true };
    expect(cursorAfterRebuild(mark, 'a', ['alpha', 'beta', 'gamma'], 2)).toBe(0);
  });

  it('clamps when the row is gone, because there is nothing to follow', () => {
    const mark = { key: 'deleted', search: 'q', at: 3, moved: true };
    expect(cursorAfterRebuild(mark, 'q', ['a', 'b'], 3)).toBe(1);
    expect(cursorAfterRebuild(mark, 'q', [], 3)).toBe(0);
  });

  it('follows the row a move in the same render reached, not the row the mark was on before it', () => {
    // A ↓ and a rebuild in one render (a source landing as the key is pressed): the index is
    // the move's, into the list the user saw (`on`), and the mark is the commit's before it.
    // Following the mark's own row undid the ↓ — the prefixes flake, ↵ on the row above.
    const on = ['>', '!', '=', '@'];
    const mark = { key: '!', search: '?', at: 1, moved: true, on };
    expect(cursorAfterRebuild(mark, '?', ['>', '!', '=', '@'], 2)).toBe(2);
    // With a row landing above, it is the reached row that is followed, by its key.
    expect(cursorAfterRebuild(mark, '?', ['new', '>', '!', '=', '@'], 2)).toBe(3);
    // The first move off a cursor nobody had moved is a move too.
    const still = { key: '>', search: '?', at: 0, moved: false, on };
    expect(cursorAfterRebuild(still, '?', ['new', '>', '!', '=', '@'], 1)).toBe(2);
    // And a cursor that did not move in that render follows the mark's row, as before.
    expect(cursorAfterRebuild(mark, '?', ['new', '>', '!', '=', '@'], 1)).toBe(2);
  });

  it('puts a cursor nobody moved back at the top when the top moves up under it', () => {
    // All opens on the newest Recent clip, below Kept (`rows.ts::openingIndex`), so its top is
    // past the pins. Folding Kept — a click, or the setting landing after the clips at launch —
    // moves the top to row 0; a clamp kept the old index and drew the cursor on the third
    // Recent clip, so ↵ pasted a clip nobody chose instead of the last copy.
    const still = { key: 'r1', search: '', at: 8, moved: false, on: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'r1', 'r2', 'r3'] };
    expect(cursorAfterRebuild(still, '', ['r1', 'r2', 'r3'], 8, 0)).toBe(0);
    // A cursor the user moved is still followed by its row.
    const chosen = { ...still, key: 'r2', at: 9, moved: true };
    expect(cursorAfterRebuild(chosen, '', ['r1', 'r2', 'r3'], 9, 0)).toBe(1);
  });

  it('clamps with no mark at all, as on the first list', () => {
    expect(cursorAfterRebuild(null, '', ['a', 'b', 'c'], 5)).toBe(2);
  });
});
