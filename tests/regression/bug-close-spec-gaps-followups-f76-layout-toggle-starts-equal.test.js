import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  createContainerNode,
} from "../mocks/helpers/index.js";

/**
 * close-spec-gaps-followups:F76 (LayoutToggle; ruled 2026-11-18): flipping a split between
 * horizontal and vertical kept its percents, so a column 70 percent wide became a row 70
 * percent high, while a drop or an auto-reorient that turns a container starts it equal.
 *
 * Root cause: the `LayoutToggle` handler (`command.js`) flips `layout` and writes no
 * percent.
 *
 * Fix: the handler calls `resetSiblingPercent` on the container it flips.
 */
describe("close-spec-gaps-followups:F76: LayoutToggle starts equal when it flips the axis", () => {
  let ctx;

  beforeEach(() => {
    ctx = createWindowManagerFixture();
  });

  afterEach(() => ctx.cleanup());

  it("starts a flipped split equal, both ways", () => {
    const mo0 = ctx.tree.findNode("mo0ws0");
    mo0.layout = LAYOUT_TYPES.HSPLIT;
    const split = createContainerNode(mo0, LAYOUT_TYPES.HSPLIT);
    const nodes = [0.7, 0.3].map((percent, i) => {
      const node = ctx.tree.createNode(
        split.nodeValue,
        NODE_TYPES.WINDOW,
        createMockWindow({ id: `W${i}` })
      );
      node.mode = WINDOW_MODES.TILE;
      node.percent = percent;
      return node;
    });
    ctx.display.get_focus_window.mockReturnValue(nodes[0].nodeValue);

    ctx.windowManager.command({ name: "LayoutToggle" });

    expect(split.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(nodes.map((n) => n.percent)).toEqual([0, 0]);

    nodes[0].percent = 0.6;
    nodes[1].percent = 0.4;
    ctx.windowManager.command({ name: "LayoutToggle" });

    expect(split.layout).toBe(LAYOUT_TYPES.HSPLIT);
    expect(nodes.map((n) => n.percent)).toEqual([0, 0]);
  });
});
