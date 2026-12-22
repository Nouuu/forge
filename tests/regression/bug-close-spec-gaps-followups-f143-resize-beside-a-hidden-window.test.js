import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
} from "../mocks/helpers/index.js";
import { Rectangle, GrabOp } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F143 (iteration 1 review, by code trace): four windows at 50, 30,
 * 10 and 10 %. Minimize the first, then drag the edge between the next two by 50 px: the
 * dragged window grows by 122 px and the last one, not touched, loses 89.
 *
 * Root cause: since F76 a window that floats or is minimized keeps its share, so the shares of
 * the tiled windows left no longer add up to 1. Drawing rescales them, but a resize writes its
 * pair as shares of the real width beside siblings still on the old scale, then normalizes the
 * mix. `window-expand` adds a real width to a stored share the same way.
 *
 * Fix: every resize normalizes the tiled siblings before it reads or writes the pair.
 */
describe("close-spec-gaps-followups:F143: a resize beside a hidden window moves one edge", () => {
  let ctx, wm, row;

  // One HSPLIT monitor of 1000 px. `shares` in order, drawn by the real render.
  function build(shares) {
    const { monitor } = getWorkspaceAndMonitor(ctx);
    monitor.layout = LAYOUT_TYPES.HSPLIT;
    row = shares.map((percent, i) => {
      const win = createMockWindow({
        wm_class: "TestApp",
        id: 2001 + i,
        title: `W${i}`,
        allows_resize: true,
        workspace: ctx.workspaces[0],
        rect: new Rectangle({ x: 0, y: 0, width: 250, height: 600 }),
      });
      const node = ctx.tree.createNode(monitor.nodeValue, NODE_TYPES.WINDOW, win);
      node.mode = WINDOW_MODES.TILE;
      node.percent = percent;
      return node;
    });
    wm.renderTree("setup");
  }

  const width = (n) => n.rect.width;

  function minimize(node) {
    node.nodeValue.minimized = true;
    wm._onMinimizeChange("minimize", { metaWindow: node.nodeValue });
    wm.renderTree("after");
  }

  // Drag `node`'s right edge by `px`, as Mutter reports it.
  function dragRightEdge(node, px) {
    const start = { ...node.rect };
    node.initRect = start;
    node.initGrabOp = GrabOp.RESIZING_E;
    wm.grabOp = GrabOp.RESIZING_E;
    node.nodeValue.get_frame_rect = () => new Rectangle({ ...start, width: start.width + px });
    ctx.display.get_focus_window.mockReturnValue(node.nodeValue);
    wm._handleResizing(node);
    wm.renderTree("resized");
  }

  beforeEach(() => {
    ctx = createWindowManagerFixture({
      globals: {
        display: {
          monitorCount: 1,
          monitorGeometries: [{ x: 0, y: 0, width: 1000, height: 600 }],
        },
        workspaceManager: { workspaceCount: 1 },
      },
    });
    wm = ctx.windowManager;
    global.Meta = { ...(global.Meta || {}), GrabOp };
    build([0.5, 0.3, 0.1, 0.1]);
    minimize(row[0]);
  });

  afterEach(() => {
    ctx.cleanup();
    delete global.Meta;
  });

  it("draws the three left in proportion", () => {
    expect(row.slice(1).map(width)).toEqual([600, 200, 200]);
  });

  it("moves only the dragged edge", () => {
    dragRightEdge(row[1], 50);

    expect(Math.abs(width(row[1]) - 650)).toBeLessThanOrEqual(2);
    expect(Math.abs(width(row[2]) - 150)).toBeLessThanOrEqual(2);
    expect(Math.abs(width(row[3]) - 200)).toBeLessThanOrEqual(2);
  });

  it("expands by the pixels asked", () => {
    ctx.display.get_focus_window.mockReturnValue(row[1].nodeValue);
    wm.expand(50);

    expect(Math.abs(width(row[1]) - 650)).toBeLessThanOrEqual(2);
    expect(Math.abs(width(row[3]) - 200)).toBeLessThanOrEqual(2);
  });
});
