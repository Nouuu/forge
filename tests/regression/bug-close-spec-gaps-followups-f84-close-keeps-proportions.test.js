import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  createContainerNode,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F84 (upstream 5e1c427; live 2026-11-16 10:25): closing a window
 * inside a nested container put its siblings back to equal shares. A terminal opened and
 * closed in a column the user had resized (Zed 890 px, Brave 1268 px) left the two rows at
 * 1079 px each.
 *
 * Root cause: `cleanUpParent` in `Tree.removeNode` called `resetSiblingPercent` on the CON
 * that lost the window, and on that CON's parent when it emptied. A close directly under a
 * MONITOR writes nothing, so the same close there kept the proportions.
 *
 * Fix: both CON-level resets become `redistributeSiblingPercent`. `_reorientOnClose`
 * relied on the reset to start a flipped container equal; it now resets the container
 * itself when the layout it computes differs from the current one.
 */
describe("close-spec-gaps-followups:F84: a close keeps the siblings' proportions", () => {
  let ctx, mo0, mo1;

  function win(id, parent, percent, monitor = 0, mode = WINDOW_MODES.TILE) {
    const metaWindow = createMockWindow({
      id,
      monitor,
      rect: new Rectangle({ x: monitor * 1920, y: 0, width: 480, height: 1080 }),
    });
    const node = ctx.tree.createNode(parent.nodeValue, NODE_TYPES.WINDOW, metaWindow);
    node.mode = mode;
    if (percent) node.percent = percent;
    return node;
  }

  function con(parent, layout, percent) {
    const node = createContainerNode(parent, layout);
    if (percent) node.percent = percent;
    return node;
  }

  function expectPercents(node, expected) {
    const got = node.childNodes.map((n) => n.percent);
    expect(got).toHaveLength(expected.length);
    got.forEach((p, i) => expect(p).toBeCloseTo(expected[i], 6));
  }

  beforeEach(() => {
    ctx = createWindowManagerFixture({ globals: { display: { monitorCount: 2 } } });
    mo0 = ctx.tree.findNode("mo0ws0");
    mo1 = ctx.tree.findNode("mo1ws0");
    for (const m of [mo0, mo1]) m.layout = LAYOUT_TYPES.HSPLIT;
  });

  afterEach(() => ctx.cleanup());

  it("keeps the proportions of a column that loses a window", () => {
    const column = con(mo0, LAYOUT_TYPES.VSPLIT);
    const a = win("A", column, 0.5);
    win("B", column, 0.3);
    win("C", column, 0.2);

    ctx.tree.removeNode(a);

    expectPercents(column, [0.6, 0.4]);
  });

  it("keeps the proportions of the container around a column that empties", () => {
    const row = con(mo0, LAYOUT_TYPES.HSPLIT);
    const b = win("B", row, 0.6);
    const c = win("C", row, 0.2);
    const inner = con(row, LAYOUT_TYPES.VSPLIT, 0.2);
    const x = win("X", inner);
    win("F", inner, 0, 0, WINDOW_MODES.FLOAT);

    ctx.tree.removeNode(x);

    expect(b.percent / c.percent).toBeCloseTo(3, 6);
  });

  it("leaves a monitor's values as they were", () => {
    const a = win("A", mo0, 0.4);
    const b = win("B", mo0, 0.3);
    const c = win("C", mo0, 0.3);

    ctx.tree.removeNode(c);

    expect(a.percent).toBe(0.4);
    expect(b.percent).toBe(0.3);
  });

  it("restarts equal a column that auto-reorient turns on close", () => {
    ctx.settings.set_boolean("auto-reorient-on-close", true);
    // A portrait column (half of monitor 1), so a reorient turns it VSPLIT.
    const column = con(mo1, LAYOUT_TYPES.HSPLIT);
    const a = win("A", column, 0.5, 1);
    win("B", column, 0.3, 1);
    win("C", column, 0.2, 1);
    win("E", mo1, 0, 1);
    ctx.windowManager.renderTree("setup");

    ctx.tree.removeNode(a);

    expect(column.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(column.childNodes.map((n) => n.percent || 0)).toEqual([0, 0]);
  });

  it("keeps the proportions of a column auto-reorient leaves as it was", () => {
    ctx.settings.set_boolean("auto-reorient-on-close", true);
    // A landscape row (the whole monitor 1), so a reorient keeps it HSPLIT.
    const row = con(mo1, LAYOUT_TYPES.HSPLIT);
    const a = win("A", row, 0.5, 1);
    win("B", row, 0.3, 1);
    win("C", row, 0.2, 1);
    ctx.windowManager.renderTree("setup");

    ctx.tree.removeNode(a);

    expect(row.layout).toBe(LAYOUT_TYPES.HSPLIT);
    expectPercents(row, [0.6, 0.4]);
  });

  it("keeps two resized rows as they were after a window opens and closes among them", () => {
    const column = con(mo0, LAYOUT_TYPES.VSPLIT);
    const zed = win("Zed", column, 890 / 2158);
    const brave = win("Brave", column, 1268 / 2158);
    const terminal = win("Terminal", column);
    ctx.tree.insertChildPercent(column, terminal);

    ctx.tree.removeNode(terminal);
    ctx.windowManager.renderTree("closed");

    expect(zed.percent / brave.percent).toBeCloseTo(890 / 1268, 6);
    expect(zed.rect.height / brave.rect.height).toBeCloseTo(890 / 1268, 1);
  });
});
