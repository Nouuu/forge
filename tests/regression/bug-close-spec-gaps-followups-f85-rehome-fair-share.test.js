import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MotionDirection } from "../mocks/gnome/Meta.js";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
} from "../mocks/helpers/index.js";

/**
 * close-spec-gaps-followups:F85 (upstream 3a54f81): a tiled window re-homed to another
 * workspace or monitor kept the percent it had at its source, a share of the source, not of
 * the destination. A window at 0.1 next to two at 0.5 drew at 9 percent.
 *
 * Root cause: `_rehomeWindowPreservingContainer` (`window.js`) did a plain
 * `destNode.appendChild(nodeToMove)`, and the next workspace shifted by an insert counted
 * the arrivals as its own when its windows left (they were rescaled together).
 *
 * Fix: the siblings going to the same place move together as one cohort and keep their
 * proportions; when windows that live at the destination stay there, each arrival gets a
 * fair share through our `insertChildPercent` (not upstream's, which is not unset-aware).
 * Windows still under the destination node on their way out do not count as residents.
 */
describe("close-spec-gaps-followups:F85: a re-homed window gets a fair share", () => {
  let ctx, tree, wm;

  beforeEach(() => {
    ctx = createWindowManagerFixture({
      globals: { workspaceManager: { workspaceCount: 4, activeWorkspaceIndex: 0 } },
    });
    tree = ctx.tree;
    wm = ctx.windowManager;
    vi.spyOn(wm, "renderTree").mockImplementation(() => {});
    vi.spyOn(wm, "trackCurrentMonWs").mockImplementation(() => {});
    for (let i = 0; i < 4; i++) {
      const { monitor } = getWorkspaceAndMonitor(ctx, i, 0);
      monitor.layout = LAYOUT_TYPES.HSPLIT;
      monitor.rect = { x: 0, y: 0, width: 1920, height: 1080 };
    }
  });

  afterEach(() => ctx.cleanup());

  function addWindow(id, ws, percent) {
    const { monitor } = getWorkspaceAndMonitor(ctx, ws, 0);
    const win = createMockWindow({ id });
    win._workspace = ctx.workspaces[ws];
    win._monitor = 0;
    const node = tree.createNode(monitor.nodeValue, NODE_TYPES.WINDOW, win);
    node.mode = WINDOW_MODES.TILE;
    node.percent = percent;
    return node;
  }

  const moveTo = (nodes, ws) => nodes.forEach((n) => (n.nodeValue._workspace = ctx.workspaces[ws]));

  it("gives a window that joins two resized windows a third, not its old share", () => {
    const x = addWindow("X", 0, 0.1);
    const y = addWindow("Y", 0, 0.9);
    const r1 = addWindow("R1", 1, 0.5);
    const r2 = addWindow("R2", 1, 0.5);

    moveTo([x], 1);
    wm._reconcileWindowHomes();

    expect(x.parentNode).toBe(r1.parentNode);
    for (const n of [x, r1, r2]) expect(n.percent).toBeCloseTo(1 / 3, 6);
    expect(y.percent).toBeCloseTo(1, 6);
  });

  it("keeps the proportions of a whole layout that moves where nobody lives", () => {
    const a = addWindow("A", 1, 0.7);
    const b = addWindow("B", 1, 0.3);

    moveTo([a, b], 2);
    wm._reconcileWindowHomes();

    const { monitor } = getWorkspaceAndMonitor(ctx, 2, 0);
    expect(monitor.childNodes).toEqual([a, b]);
    expect(a.percent).toBeCloseTo(0.7, 6);
    expect(b.percent).toBeCloseTo(0.3, 6);
  });

  it("keeps both layouts' proportions when one workspace's layout shifts onto the next", () => {
    const a = addWindow("A", 1, 0.7);
    const b = addWindow("B", 1, 0.3);
    const c = addWindow("C", 2, 0.4);
    const d = addWindow("D", 2, 0.6);

    moveTo([a, b], 2);
    moveTo([c, d], 3);
    wm._reconcileWindowHomes();

    expect(a.percent / b.percent).toBeCloseTo(0.7 / 0.3, 6);
    expect(c.percent / d.percent).toBeCloseTo(0.4 / 0.6, 6);
  });
});

/**
 * close-spec-gaps-followups:F85, cross-monitor keyboard Move: `Tree.move` calls
 * `extWm.move()` before the reparent, and Mutter may emit `window-entered-monitor` inside
 * that call, so the re-home gives the window its share first and `_finishMove` gives it
 * again. `insertChildPercent` scales the others to what the newcomer leaves, so the second
 * call must land on the same sizes: one share, not two.
 */
describe("close-spec-gaps-followups:F85: a cross-monitor keyboard Move gives one share", () => {
  let ctx;

  beforeEach(() => {
    ctx = createWindowManagerFixture({ globals: { display: { monitorCount: 2 } } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.cleanup();
  });

  it("gives the moved window a third and keeps the target's ratio", () => {
    const wm = ctx.windowManager;
    const mo0 = ctx.tree.findNode("mo0ws0");
    const mo1 = ctx.tree.findNode("mo1ws0");
    for (const m of [mo0, mo1]) m.layout = LAYOUT_TYPES.HSPLIT;
    const add = (id, parent, monitor, percent) => {
      const win = createMockWindow({ id, monitor, workspace: ctx.workspaces[0] });
      const node = ctx.tree.createNode(parent.nodeValue, NODE_TYPES.WINDOW, win);
      node.mode = WINDOW_MODES.TILE;
      node.percent = percent;
      return node;
    };
    const moved = add("M", mo0, 0, 0);
    const left = add("L", mo1, 1, 0.6);
    const right = add("R", mo1, 1, 0.4);

    vi.spyOn(ctx.tree, "next").mockReturnValue(mo1);
    vi.spyOn(wm, "rectForMonitor").mockReturnValue({ x: 1920, y: 0, width: 960, height: 1080 });
    vi.spyOn(wm.focusManager, "movePointerWith").mockImplementation(() => {});
    // Mutter's enter signal, once, inside the move (the re-home may move again).
    vi.spyOn(wm, "move").mockImplementation((metaWindow) => {
      if (metaWindow._monitor === 1) return;
      metaWindow._monitor = 1;
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", 1, metaWindow);
    });

    const rehome = vi.spyOn(wm, "_rehomeWindowPreservingContainer");

    ctx.tree.move(moved, MotionDirection.RIGHT);

    // Both paths ran: the re-home inside the move, then _finishMove.
    expect(rehome).toHaveBeenCalledTimes(1);
    expect(moved.parentNode).toBe(mo1);
    expect(moved.percent).toBeCloseTo(1 / 3, 6);
    expect(left.percent / right.percent).toBeCloseTo(1.5, 6);
    expect(mo1.childNodes.reduce((s, n) => s + n.percent, 0)).toBeCloseTo(1, 6);
  });
});
