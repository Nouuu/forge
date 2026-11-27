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
 * close-spec-gaps-followups:F76 (float and minimize; ruled 2026-11-18): floating or
 * minimizing a window put its siblings back to equal shares, and so did tiling it again or
 * restoring it, so a resized column lost its sizes each time a window left it for a moment.
 *
 * Root cause: `floatToggle` (`command.js`) and `_onMinimizeChange` (`window.js`) called
 * `resetSiblingPercent` on the window's container (and on its parent when it had no tiled
 * window left).
 *
 * Fix: a window leaving the tiled set writes nothing (`computeSizes` draws only the tiled
 * children, so the others keep their proportions); a window joining it again gets a fair
 * share through `insertChildPercent`.
 */
describe("close-spec-gaps-followups:F76: float and minimize keep the others' sizes", () => {
  const FLOAT_ACTION = { x: "center", y: "center", width: 0.65, height: 0.75 };
  let ctx, column, a, b, c;

  function win(id, percent) {
    const metaWindow = createMockWindow({
      id,
      wm_class: `App${id}`,
      title: `Window ${id}`,
      allows_resize: true,
      rect: new Rectangle({ x: 0, y: 0, width: 960, height: 1080 }),
      workspace: ctx.workspaces[0],
    });
    const node = ctx.tree.createNode(column.nodeValue, NODE_TYPES.WINDOW, metaWindow);
    node.mode = WINDOW_MODES.TILE;
    node.percent = percent;
    return node;
  }

  const height = (n) => n.rect.height;

  beforeEach(() => {
    ctx = createWindowManagerFixture();
    const mo0 = ctx.tree.findNode("mo0ws0");
    mo0.layout = LAYOUT_TYPES.HSPLIT;
    column = createContainerNode(mo0, LAYOUT_TYPES.VSPLIT);
    a = win("A", 0.5);
    b = win("B", 0.3);
    c = win("C", 0.2);
    ctx.windowManager.renderTree("setup");
  });

  afterEach(() => ctx.cleanup());

  function floatToggle(node) {
    ctx.display.get_focus_window.mockReturnValue(node.nodeValue);
    ctx.windowManager.command({ name: "FloatToggle", ...FLOAT_ACTION });
    ctx.windowManager.renderTree("after");
  }

  function minimize(node, minimized) {
    node.nodeValue.minimized = minimized;
    ctx.windowManager._onMinimizeChange(minimized ? "minimize" : "unminimize", {
      metaWindow: node.nodeValue,
    });
    ctx.windowManager.renderTree("after");
  }

  it("keeps the others' proportions while a window floats, and gives it a fair share back", () => {
    floatToggle(a);

    expect(a.isFloat()).toBe(true);
    expect(height(b) / height(c)).toBeCloseTo(1.5, 1);

    floatToggle(a);

    expect(a.isFloat()).toBe(false);
    expect(a.percent).toBeCloseTo(1 / 3, 6);
    expect(b.percent / c.percent).toBeCloseTo(1.5, 6);
  });

  it("keeps the others' proportions while a window is minimized, and gives it a fair share back", () => {
    minimize(a, true);

    expect(height(b) / height(c)).toBeCloseTo(1.5, 1);

    minimize(a, false);

    expect(a.percent).toBeCloseTo(1 / 3, 6);
    expect(b.percent / c.percent).toBeCloseTo(1.5, 6);
  });

  it("resizes the pair it was asked to after a minimize", () => {
    minimize(a, true);
    ctx.display.get_focus_window.mockReturnValue(b.nodeValue);

    ctx.windowManager.applyGoldenRatio();

    expect(b.percent + c.percent).toBeCloseTo(1, 6);
    expect(b.percent / c.percent).toBeCloseTo(1.618, 2);
  });
});
