import { describe, it, expect, beforeEach, afterEach } from "vitest";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import {
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
  createWindowNode,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F118 (live 2026-12-03): after a resume the tree built for the
 * laptop alone was drawn on the dock's new monitor 0, the 4K, so every window ended piled on
 * that screen, and the reload that ended the settle kept them there.
 *
 * Root cause: while the F78 settle waits, every render still places the windows from a tree
 * whose monitor indices belong to the previous set.
 *
 * Fix: the idle render of `renderTree` places nothing while a settle is pending and the live
 * monitor set differs from the tree's. The end of the settle renders or reloads.
 */
const LAPTOP = { x: 0, y: 0, width: 1920, height: 1200 };
const WIDE = { x: 0, y: 0, width: 3840, height: 2160 };
const LAPTOP_BELOW = { x: 960, y: 2160, width: 1920, height: 1200 };

let timers, pending;
const realIdleAdd = GLib.idle_add;
const realTimeoutAdd = GLib.timeout_add;
const realSourceRemove = GLib.Source.remove;

function installClock() {
  pending = [];
  timers = [];
  let nextId = 1;
  GLib.idle_add = (priority, cb) => {
    pending.push(cb);
    return pending.length;
  };
  GLib.timeout_add = (priority, interval, cb) => {
    timers.push({ id: nextId, interval, cb });
    return nextId++;
  };
  GLib.Source.remove = (id) => {
    timers = timers.filter((t) => t.id !== id);
    return true;
  };
}

function restoreClock() {
  GLib.idle_add = realIdleAdd;
  GLib.timeout_add = realTimeoutAdd;
  GLib.Source.remove = realSourceRemove;
  Main.sessionMode.isLocked = false;
}

const flush = () => {
  while (pending.length) pending.shift()();
};

describe("close-spec-gaps-followups:F118: a settle holds the render of a stale tree", () => {
  let ctx, display, wm, a, b;

  function setScreens(geometries, primary = 0) {
    display.get_n_monitors.mockReturnValue(geometries.length);
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_primary_monitor.mockReturnValue(primary);
    // move() clamps against the monitor under the target rect, among the live ones.
    display.get_monitor_index_for_rect.mockImplementation(({ y }) =>
      geometries.findIndex((g) => y >= g.y && y < g.y + g.height)
    );
  }

  const frame = (n) => {
    const { x, y, width, height } = n.nodeValue.get_frame_rect();
    return { x, y, width, height };
  };

  beforeEach(() => {
    installClock();
    ctx = createWindowManagerFixture({
      globals: {
        display: { monitorCount: 1, monitorGeometries: [LAPTOP] },
        workspaceManager: { workspaceCount: 1 },
      },
    });
    display = ctx.display;
    wm = ctx.windowManager;
    wm.reloadTree("prime");
    flush();
    const { monitor } = getWorkspaceAndMonitor(ctx, 0, 0);
    a = createWindowNode(ctx.tree, monitor, { windowOverrides: { id: "a" } }).nodeWindow;
    b = createWindowNode(ctx.tree, monitor, { windowOverrides: { id: "b" } }).nodeWindow;
    display.get_tab_list.mockReturnValue([a.nodeValue, b.nodeValue]);
    wm.renderTree("setup");
    flush();

    // The dock comes back near the lock: the 4K takes index 0, the laptop index 1, and
    // Mutter keeps both windows on the laptop panel.
    Main.sessionMode.isLocked = true;
    setScreens([WIDE, LAPTOP_BELOW], 1);
    for (const [n, x] of [
      [a, 960],
      [b, 1920],
    ]) {
      n.nodeValue._monitor = 1;
      n.nodeValue.move_resize_frame(false, x, 2160, 960, 1200);
    }
    wm._onMonitorsChanged();
    flush();
  });

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("leaves every window where Mutter put it while the settle waits", () => {
    expect(wm._monitorSettleId).toBeTruthy();
    const before = [frame(a), frame(b)];

    wm.renderTree("focus", true);
    flush();

    expect([frame(a), frame(b)]).toEqual(before);
    expect(before[0].y).toBe(2160);
  });

  it("holds a render queued before the reload that ends the settle", () => {
    const before = [frame(a), frame(b)];
    wm.renderTree("focus", true);
    Main.sessionMode.isLocked = false;
    timers = timers.filter((t) => t.cb());

    // GLib runs the render first: the reload idle has a lower priority.
    pending.shift()();

    expect(wm._reloadTreeSrcId).toBeTruthy();
    expect([frame(a), frame(b)]).toEqual(before);
  });

  it("tiles them on their own screen once the settle ends", () => {
    Main.sessionMode.isLocked = false;
    timers = timers.filter((t) => t.cb());
    flush();

    const windows = ctx.tree.getNodeByType("WINDOW");
    expect(windows.length).toBe(2);
    for (const n of windows) {
      expect(ctx.tree.findAncestorMonitor(n).nodeValue).toBe("mo1ws0");
      expect(frame(n).y).toBeGreaterThanOrEqual(2160);
    }
  });

  it("renders at once when the tree's own set is back, the settle still armed", () => {
    setScreens([LAPTOP]);
    for (const n of [a, b]) {
      n.nodeValue._monitor = 0;
      n.nodeValue.move_resize_frame(false, 500, 500, 300, 300);
    }
    wm._onMonitorsChanged();
    flush();

    expect(wm._monitorSettleId).toBeTruthy();
    expect(frame(a).width).toBeGreaterThan(900);
    expect(frame(b).x).toBeGreaterThan(frame(a).x);
  });
});
