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
 * close-spec-gaps-followups:F142 (iteration 1 review; the re-track shows in the live journal
 * inside four settles, 2026-12-03 to 2026-12-22, each ended by a reload): a screen drops,
 * Mutter sends its windows to the primary, GNOME adds a dynamic workspace, and the layout of
 * the side screen is gone when the screen comes back.
 *
 * Root cause: `_onWorkareasChanged` re-tracks every window when a workspace was added or
 * removed. That re-home is not held by the settle, so it files the windows by the monitor
 * Mutter left them on into the tree of the set that is about to return.
 *
 * Fix: while the monitors are in flux it only renders, and leaves the workspace flags for the
 * next `workareas-changed`.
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

describe("close-spec-gaps-followups:F142: a workspace change during a settle re-homes nothing", () => {
  let ctx, tree, display, wm, reloadSpy, group, a, c, d;

  function setScreens(geometries) {
    display.get_n_monitors.mockReturnValue(geometries.length);
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_monitor_index_for_rect.mockImplementation(({ x }) =>
      geometries.findIndex((g) => x >= g.x && x < g.x + g.width)
    );
  }

  const monitorOf = (n) => tree.findAncestorMonitor(n).nodeValue;

  beforeEach(() => {
    installClock();
    ctx = createWindowManagerFixture({
      globals: {
        display: { monitorCount: 2, monitorGeometries: [WIDE, SIDE] },
        workspaceManager: { workspaceCount: 1 },
      },
    });
    tree = ctx.tree;
    display = ctx.display;
    wm = ctx.windowManager;
    wm.reloadTree("prime");
    flush();
    const { monitor: mo0 } = getWorkspaceAndMonitor(ctx, 0, 0);
    const { monitor: mo1 } = getWorkspaceAndMonitor(ctx, 0, 1);
    a = createWindowNode(tree, mo0, { windowOverrides: { id: "a", monitor: 0 } }).nodeWindow;
    group = createContainerNode(mo1, LAYOUT_TYPES.VSPLIT);
    c = createWindowNode(tree, group, { windowOverrides: { id: "c", monitor: 1 } }).nodeWindow;
    d = createWindowNode(tree, group, { windowOverrides: { id: "d", monitor: 1 } }).nodeWindow;
    display.get_tab_list.mockReturnValue([a, c, d].map((n) => n.nodeValue));
    reloadSpy = vi.spyOn(wm, "reloadTree");

    // The side screen drops, Mutter sends its windows to the primary, GNOME adds a workspace.
    setScreens([WIDE]);
    for (const n of [c, d]) n.nodeValue._monitor = 0;
    wm._onMonitorsChanged();
    flush();
    wm.workspaceAdded = true;
    wm._onWorkareasChanged(display);
    flush();
  });

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("keeps the side screen's layout for its return", () => {
    expect(group.childNodes).toEqual([c, d]);
    expect(monitorOf(c)).toBe("mo1ws0");

    setScreens([WIDE, SIDE]);
    wm._onMonitorsChanged();
    flush();
    wm._onWorkareasChanged(display);
    flush();
    timers = timers.filter((t) => t.cb());
    flush();

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(group.childNodes).toEqual([c, d]);
    expect(group.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(c.nodeValue.get_frame_rect().x).toBe(SIDE.x);
  });

  it("re-tracks at the first work area change after the settle", () => {
    setScreens([WIDE, SIDE]);
    for (const n of [c, d]) n.nodeValue._monitor = 1;
    wm._onMonitorsChanged();
    timers = timers.filter((t) => t.cb());
    flush();
    const track = vi.spyOn(wm, "trackCurrentWindows");

    wm._onWorkareasChanged(display);
    wm._onWorkareasChanged(display);

    expect(track).toHaveBeenCalledTimes(1);
  });
});
