import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  setPointer,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F79 (found by the F76 review, 2026-11-03): with two windows side
 * by side directly under a monitor, a window from elsewhere dropped on the top or bottom
 * edge of one of them stacked all three as full-width rows, instead of sharing the column
 * it was dropped on.
 *
 * Root cause: `_executeDropOperation` reuses the monitor itself as the new split when it
 * holds exactly two windows, a shortcut meant for one of those two being dropped on the
 * other. It did not check where the dragged window came from, so a third window turned the
 * whole monitor perpendicular.
 *
 * Fix: the monitor is reused only for a window that already sits under it; any other window
 * gets a new container with the target, which keeps the target's share of the row.
 */
describe("close-spec-gaps-followups:F79: an edge drop beside two windows keeps the row", () => {
  let ctx, mo0, mo1;

  function win(id, parent, x, percent, monitor = 0) {
    const metaWindow = createMockWindow({
      id,
      monitor,
      rect: new Rectangle({ x, y: 0, width: 960, height: 1080 }),
    });
    const node = ctx.tree.createNode(parent.nodeValue, NODE_TYPES.WINDOW, metaWindow);
    node.mode = WINDOW_MODES.TILE;
    if (percent) node.percent = percent;
    return node;
  }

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

  beforeEach(() => {
    ctx = createWindowManagerFixture({ globals: { display: { monitorCount: 2 } } });
    mo0 = ctx.tree.findNode("mo0ws0");
    mo1 = ctx.tree.findNode("mo1ws0");
    for (const m of [mo0, mo1]) m.layout = LAYOUT_TYPES.HSPLIT;
  });

  afterEach(() => ctx.cleanup());

  it("shares the target's column with a window from another monitor", () => {
    const a = win("A", mo0, 0, 0.7);
    const b = win("B", mo0, 1344, 0.3);
    const d = win("D", mo1, 1920, 0, 1);

    dropAt(d, b, 0.5, 0.9);

    expect(mo0.layout).toBe(LAYOUT_TYPES.HSPLIT);
    expect(mo0.childNodes).toEqual([a, b.parentNode]);
    expect(b.parentNode.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(b.parentNode.childNodes).toEqual([b, d]);
    expect(mo0.childNodes.map((n) => n.percent)).toEqual([0.7, 0.3]);
  });

  it("still turns the monitor when one of its two windows drops on the other", () => {
    const a = win("A", mo0, 0, 0.7);
    const b = win("B", mo0, 1344, 0.3);

    dropAt(a, b, 0.5, 0.9);

    expect(mo0.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(mo0.childNodes).toEqual([b, a]);
  });
});
