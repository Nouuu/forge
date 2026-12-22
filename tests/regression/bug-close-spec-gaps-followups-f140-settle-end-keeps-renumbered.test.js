import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
  createWindowNode,
  createContainerNode,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F140 (live 2026-12-04 13:29): a dock dropped and restored the
 * same two screens in the other index order. F116 refused the sync at 13:29:26, because the
 * windows Mutter had moved during the flap did not report the mapped monitor, and at
 * 13:29:42 the end of the settle reloaded the tree flat.
 *
 * Root cause: `_onMonitorsSettled` compares the exact monitor key only. It never tries
 * `_syncSameScreens`, whose window veto would refuse anyway: that check protects the moment
 * of the signal, and says nothing after a flap has moved the windows around.
 *
 * Fix: the end of the settle calls `_syncSameScreens(true)`, which accepts the same screens on
 * the rects alone, as an identical key is accepted.
 *
 * CI 2026-12-22 (GNOME 49 and 50, a monitor moved by 120 px): a "moved" set first kept the
 * veto there, and the tree reloaded flat. Mutter sends each window to its preferred monitor
 * first (`meta_window_find_monitor_from_id`), not to the one it is on, so a window that was
 * opened on another screen leaves on any change. And its `window-added` re-homed it in the
 * tree during the settle, which held `window-entered-monitor` only.
 */
const WIDE = { x: 0, y: 0, width: 3440, height: 1440 };
const SIDE = { x: 3440, y: 0, width: 2560, height: 1440 };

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

describe("close-spec-gaps-followups:F140: the end of a settle keeps renumbered screens", () => {
  let ctx, tree, display, wm, reloadSpy, column, a, b, c;

  function setScreens(geometries, primary) {
    display.get_n_monitors.mockReturnValue(geometries.length);
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_primary_monitor.mockReturnValue(primary);
    // move() clamps against the monitor under the target rect, among the live ones.
    display.get_monitor_index_for_rect.mockImplementation(({ x }) =>
      geometries.findIndex((g) => x >= g.x && x < g.x + g.width)
    );
  }

  // A flap near the lock: the side screen drops, Mutter piles every window on index 0, then
  // the screens come back as `geometries` with the windows still on index 0.
  function flapTo(geometries, primary) {
    Main.sessionMode.isLocked = true;
    setScreens([WIDE], 0);
    c.nodeValue._monitor = 0;
    wm._onMonitorsChanged();
    flush();
    setScreens(geometries, primary);
    wm._onMonitorsChanged();
    flush();
  }

  function settle() {
    Main.sessionMode.isLocked = false;
    timers = timers.filter((t) => t.cb());
    flush();
  }

  const monitorOf = (n) => tree.findAncestorMonitor(n).nodeValue;

  beforeEach(() => {
    installClock();
    ctx = createWindowManagerFixture({
      globals: {
        display: { monitorCount: 2, monitorGeometries: [WIDE, SIDE] },
        workspaceManager: { workspaceCount: 2 },
      },
    });
    tree = ctx.tree;
    display = ctx.display;
    wm = ctx.windowManager;
    wm.reloadTree("prime");
    flush();
    const { monitor: mo0 } = getWorkspaceAndMonitor(ctx, 0, 0);
    const { monitor: mo1 } = getWorkspaceAndMonitor(ctx, 0, 1);
    column = createContainerNode(mo0, LAYOUT_TYPES.VSPLIT);
    a = createWindowNode(tree, column, { windowOverrides: { id: "a", monitor: 0 } }).nodeWindow;
    b = createWindowNode(tree, column, { windowOverrides: { id: "b", monitor: 0 } }).nodeWindow;
    c = createWindowNode(tree, mo1, { windowOverrides: { id: "c", monitor: 1 } }).nodeWindow;
    reloadSpy = vi.spyOn(wm, "reloadTree");
  });

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("keeps the layout on its screens when they settle in another order", () => {
    flapTo([SIDE, WIDE], 1);
    settle();

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(column.childNodes).toEqual([a, b]);
    expect(monitorOf(a)).toBe("mo1ws0");
    expect(monitorOf(c)).toBe("mo0ws0");
    expect(wm._monitorKey).toBe(wm._monitorSetKey());
    // The render that ends the settle puts each window back on its own screen.
    expect(a.nodeValue.get_frame_rect().x).toBeLessThan(WIDE.width);
    expect(c.nodeValue.get_frame_rect().x).toBeGreaterThanOrEqual(SIDE.x);
  });

  it("keeps the layout when a screen only moved and Mutter sent its window elsewhere", () => {
    flapTo([WIDE, { ...SIDE, y: 120 }], 0);
    settle();

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(monitorOf(c)).toBe("mo1ws0");
    expect(c.nodeValue.get_frame_rect().x).toBeGreaterThanOrEqual(SIDE.x);
  });

  it("keeps the place of a window whose window-added follows Mutter's move", () => {
    flapTo([WIDE, { ...SIDE, y: 120 }], 0);
    wm.updateMetaWorkspaceMonitor("window-added", 0, c.nodeValue);
    expect(monitorOf(c)).toBe("mo1ws0");

    settle();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(monitorOf(c)).toBe("mo1ws0");
  });

  it("still follows a window the user sends to another workspace during the settle", () => {
    flapTo([WIDE, { ...SIDE, y: 120 }], 0);
    a.nodeValue._workspace = ctx.workspaces[1];
    wm.updateMetaWorkspaceMonitor("window-added", 0, a.nodeValue);

    expect(monitorOf(a)).toBe("mo0ws1");
    expect(monitorOf(b)).toBe("mo0ws0");
  });

  it("still reloads when a screen of another size came back", () => {
    flapTo([WIDE, { ...SIDE, width: 1920, height: 1080 }], 0);
    settle();

    expect(reloadSpy).toHaveBeenCalledWith("monitors-changed");
  });

  it("still reloads when another screen became the primary", () => {
    flapTo([SIDE, WIDE], 0);
    settle();

    expect(reloadSpy).toHaveBeenCalledWith("monitors-changed");
  });
});
