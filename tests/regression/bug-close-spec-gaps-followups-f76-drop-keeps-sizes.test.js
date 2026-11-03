import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  createContainerNode,
  setPointer,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F76 (live, 2026-11-03, maintainer): a terminal dropped under a
 * tab group (Obsidian, Zed) whose column had been resized took half the column's height as
 * asked, but the column also lost its width: the row went back to equal shares.
 *
 * Root cause: `_executeDropOperation` (lib/extension/window.js) zeroed the percent of every
 * child of the target's container and of the dragged window's old parent before any drop,
 * and a zero percent takes an equal share. N22 kept the sizes for a center drop only.
 *
 * Fix: a drop keeps the sizes. The containers it touches (the target's, the dragged
 * window's old parent, and that parent's parent, which `removeEmptyCon` resets) get their
 * percents back; a new column or group takes the share of the node it wraps and its
 * children start equal; a window that arrives from elsewhere gets a fair share; a share a
 * window leaves behind goes to the rest in proportion. A swap keeps the sizes `swapPairs`
 * exchanged. A container that takes a new orientation starts equal.
 */
describe("close-spec-gaps-followups:F76: a drop keeps the sizes the user set", () => {
  let ctx, mo0, mo1;

  function win(id, parent, x, percent, monitor = 0) {
    const metaWindow = createMockWindow({
      id,
      monitor,
      rect: new Rectangle({ x, y: 0, width: 480, height: 1080 }),
    });
    const node = ctx.tree.createNode(parent.nodeValue, NODE_TYPES.WINDOW, metaWindow);
    node.mode = WINDOW_MODES.TILE;
    if (percent) node.percent = percent;
    return node;
  }

  function con(parent, layout, percent) {
    const node = createContainerNode(parent, layout);
    if (percent) node.percent = percent;
    return node;
  }

  // Drop at a point of the target's frame given as fractions of its width and height.
  function dropAt(dragged, target, fx, fy) {
    ctx.windowManager.renderTree("setup");
    dragged.mode = WINDOW_MODES.GRAB_TILE;
    ctx.windowManager.nodeWinAtPointer = target;
    const r = target.nodeValue.get_frame_rect();
    setPointer(Math.round(r.x + r.width * fx), Math.round(r.y + r.height * fy));
    ctx.windowManager.moveWindowToPointer(dragged, false);
    dragged.mode = WINDOW_MODES.TILE;
    ctx.windowManager.renderTree("drop");
  }

  const percents = (node) => node.childNodes.map((n) => n.percent);

  function expectPercents(node, expected) {
    const got = percents(node);
    expect(got).toHaveLength(expected.length);
    got.forEach((p, i) => expect(p).toBeCloseTo(expected[i], 6));
  }

  beforeEach(() => {
    ctx = createWindowManagerFixture({
      globals: { display: { monitorCount: 2 } },
      settings: { "dnd-center-layout": "tabbed", "showtab-decoration-enabled": true },
    });
    mo0 = ctx.tree.findNode("mo0ws0");
    mo1 = ctx.tree.findNode("mo1ws0");
    for (const m of [mo0, mo1]) m.layout = LAYOUT_TYPES.HSPLIT;
  });

  afterEach(() => ctx.cleanup());

  it("keeps the row's widths when a window drops under a tab group", () => {
    win("L", mo0, 0, 2 / 3);
    const group = con(mo0, LAYOUT_TYPES.TABBED, 1 / 3);
    const z = win("Z", group, 1280);
    win("O", group, 1280);
    const t = win("T", mo1, 1920, 0, 1);

    dropAt(t, z, 0.5, 0.9);

    const column = group.parentNode;
    expect(column.parentNode).toBe(mo0);
    expect(column.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(column.childNodes).toEqual([group, t]);
    expectPercents(mo0, [2 / 3, 1 / 3]);
    expect(group.percent || 0).toBe(t.percent || 0);
  });

  it("keeps a split column's widths when a window drops under one of them", () => {
    const column = con(mo0, LAYOUT_TYPES.HSPLIT);
    win("A", column, 0, 0.5);
    const b = win("B", column, 480, 0.25);
    win("C", column, 960, 0.25);
    const d = win("D", mo1, 1920, 0, 1);

    dropAt(d, b, 0.5, 0.9);

    expect(b.parentNode.parentNode).toBe(column);
    expect(b.parentNode.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expectPercents(column, [0.5, 0.25, 0.25]);
  });

  it("keeps the others' proportions and gives a fair share to a window dropped beside them", () => {
    const column = con(mo0, LAYOUT_TYPES.HSPLIT);
    const a = win("A", column, 0, 0.5);
    const b = win("B", column, 480, 0.25);
    const c = win("C", column, 960, 0.25);
    const d = win("D", mo1, 1920, 0, 1);

    dropAt(d, b, 0.9, 0.5);

    expect(column.childNodes).toEqual([a, b, d, c]);
    expect(a.percent / c.percent).toBeCloseTo(2, 6);
    expect(a.percent / b.percent).toBeCloseTo(2, 6);
    expect(d.percent).toBeCloseTo(0.25, 6);
    expect(percents(column).reduce((x, y) => x + y, 0)).toBeCloseTo(1, 6);
  });

  it("keeps the proportions of the column the window left", () => {
    const target = win("A", mo0, 0, 0);
    const source = con(mo1, LAYOUT_TYPES.HSPLIT);
    win("X", source, 1920, 0.6, 1);
    const d = win("D", source, 2400, 0.2, 1);
    win("Y", source, 2880, 0.2, 1);

    dropAt(d, target, 0.9, 0.5);

    expectPercents(source, [0.75, 0.25]);
  });

  it("keeps the moved window's width when it changes place in its column", () => {
    const column = con(mo0, LAYOUT_TYPES.HSPLIT);
    const a = win("A", column, 0, 0.5);
    const b = win("B", column, 480, 0.3);
    const d = win("D", column, 960, 0.2);

    dropAt(d, a, 0.1, 0.5);

    expect(column.childNodes).toEqual([d, a, b]);
    expectPercents(column, [0.2, 0.5, 0.3]);
  });

  it("keeps the slot sizes on a swap", () => {
    ctx.settings.set_string("dnd-center-layout", "swap");
    const column = con(mo0, LAYOUT_TYPES.HSPLIT);
    const a = win("A", column, 0, 0.5);
    const b = win("B", column, 480, 0.3);
    const d = win("D", column, 960, 0.2);

    dropAt(d, b, 0.5, 0.5);

    expect(column.childNodes).toEqual([a, d, b]);
    expectPercents(column, [0.5, 0.3, 0.2]);
  });

  /*
   * Review of the fix: a container where only some sizes are set (a window re-homed from
   * another workspace keeps an unset percent) drew the unset ones at 1/N while
   * insertChildPercent left them at 0, so the newcomer got too small a share and the next
   * resize moved boundaries nobody touched.
   */
  it("gives a newcomer its share where only some sizes are set", () => {
    const a = win("A", mo0, 0, 0.6);
    const b = win("B", mo0, 640, 0.4);
    const w = win("W", mo0, 1280);
    const d = win("D", mo1, 1920, 0, 1);

    dropAt(d, b, 0.9, 0.5);

    expect(mo0.childNodes).toEqual([a, b, d, w]);
    expectPercents(mo0, [0.3, 0.2, 0.25, 0.25]);
  });

  it("keeps the proportions of the column holding the emptied container", () => {
    const target = win("T", mo0, 0, 0);
    const column = con(mo1, LAYOUT_TYPES.HSPLIT);
    win("A", column, 1920, 0.5, 1);
    win("B", column, 2400, 0.3, 1);
    const solo = con(column, LAYOUT_TYPES.VSPLIT, 0.2);
    const d = win("D", solo, 2880, 0, 1);

    dropAt(d, target, 0.9, 0.5);

    expectPercents(column, [0.625, 0.375]);
  });

  it("restarts equal a monitor that takes a new orientation", () => {
    const d = win("D", mo0, 0, 0.7);
    const t = win("T", mo0, 1344, 0.3);

    dropAt(d, t, 0.5, 0.9);

    expect(mo0.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(mo0.childNodes.map((n) => n.percent || 0)).toEqual([0, 0]);
  });

  it("restarts equal a container that auto-reorient turns", () => {
    ctx.settings.set_boolean("auto-reorient-on-close", true);
    const target = win("T", mo0, 0, 0);
    // A portrait column (half of monitor 1), so a reorient turns it VSPLIT.
    const column = con(mo1, LAYOUT_TYPES.HSPLIT);
    win("A", column, 1920, 0.5, 1);
    win("B", column, 2240, 0.3, 1);
    const solo = con(column, LAYOUT_TYPES.VSPLIT, 0.2);
    const d = win("D", solo, 2560, 0, 1);
    win("E", mo1, 2880, 0, 1);

    dropAt(d, target, 0.9, 0.5);

    expect(column.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(column.childNodes.map((n) => n.percent || 0)).toEqual([0, 0]);
  });
});
