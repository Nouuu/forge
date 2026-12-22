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
 * close-spec-gaps-followups:F139 (live 2026-12-16 15:50, 2026-12-18 21:32, 2026-12-21 16:56):
 * with the session in use, no lock, blank or suspend near, the dock listed its two screens
 * again under new outputs. The set went from 2 monitors to 4, 3 and 2 within 3 seconds, and
 * every split was gone, whether the screens came back the same or renumbered.
 *
 * Root cause: F78 settles only near a lock. Away from one `_onMonitorsChanged` reloads on
 * each step, and the first reload already rebuilt the tree flat.
 *
 * Fix: every real change waits for the set to hold, 15 seconds near a lock as before, 5
 * seconds otherwise (the steps came 3 seconds apart). The first version of F78 deferred every
 * change and was dropped because a render snapped back a window moved right after a plug;
 * F118 holds that render, and the reload that ends the settle keeps each window where it is.
 */
const WIDE = { x: 0, y: 0, width: 3440, height: 1440 };
const SIDE = { x: 3440, y: 0, width: 2560, height: 1440 };
const GHOST_SIDE = { x: 6000, y: 0, width: 2560, height: 1440 };
const GHOST_WIDE = { x: 8560, y: 0, width: 3440, height: 1440 };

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

describe("close-spec-gaps-followups:F139: a dock flap away from a lock keeps the layout", () => {
  let ctx, tree, display, wm, reloadSpy, column, a, b, c;

  function setScreens(geometries, primary = 0) {
    display.get_n_monitors.mockReturnValue(geometries.length);
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_primary_monitor.mockReturnValue(primary);
    display.get_monitor_index_for_rect.mockImplementation(({ x }) =>
      geometries.findIndex((g) => x >= g.x && x < g.x + g.width)
    );
  }

  // Mutter moves the windows inside the change, then the shell signals.
  function change(geometries, primary, monitorOfEach) {
    setScreens(geometries, primary);
    [a, b, c].forEach((n, i) => {
      if (n.nodeValue._monitor === monitorOfEach[i]) return;
      n.nodeValue._monitor = monitorOfEach[i];
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", monitorOfEach[i], n.nodeValue);
    });
    wm._onMonitorsChanged();
    flush();
  }

  const settleTimer = () => timers.find((t) => t.id === wm._monitorSettleId);
  function settle() {
    timers = timers.filter((t) => t.cb());
    flush();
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
    column = createContainerNode(mo0, LAYOUT_TYPES.VSPLIT);
    a = createWindowNode(tree, column, { windowOverrides: { id: "a", monitor: 0 } }).nodeWindow;
    b = createWindowNode(tree, column, { windowOverrides: { id: "b", monitor: 0 } }).nodeWindow;
    c = createWindowNode(tree, mo1, { windowOverrides: { id: "c", monitor: 1 } }).nodeWindow;
    display.get_tab_list.mockReturnValue([a, b, c].map((n) => n.nodeValue));
    reloadSpy = vi.spyOn(wm, "reloadTree");
  });

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  // The live sequence: the new outputs appear beside the old ones, then the old ones go and
  // Mutter leaves every window on the first screen left.
  function flapTo(geometries, primary) {
    change([WIDE, SIDE, GHOST_SIDE, GHOST_WIDE], 0, [0, 0, 1]);
    change([WIDE, SIDE, GHOST_SIDE], 0, [0, 0, 1]);
    change(geometries, primary, [0, 0, 0]);
  }

  it("keeps the layout when the same two screens come back", () => {
    flapTo([WIDE, SIDE], 0);
    settle();

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(column.childNodes).toEqual([a, b]);
    expect(column.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(monitorOf(c)).toBe("mo1ws0");
    expect(c.nodeValue.get_frame_rect().x).toBeGreaterThanOrEqual(SIDE.x);
  });

  it("keeps the layout when they come back renumbered", () => {
    flapTo([SIDE, WIDE], 1);
    settle();

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(column.childNodes).toEqual([a, b]);
    expect(monitorOf(a)).toBe("mo1ws0");
    expect(monitorOf(c)).toBe("mo0ws0");
  });

  it("reloads once for a screen that stays, 5 seconds later", () => {
    change([WIDE, SIDE, GHOST_SIDE], 0, [0, 0, 1]);
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(settleTimer().interval).toBe(5000);

    settle();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith("monitors-changed");
    expect(tree.findNode("mo2ws0")).toBeTruthy();
  });

  it("leaves a window the user moves to the new screen before the reload", () => {
    change([WIDE, SIDE, GHOST_SIDE], 0, [0, 0, 1]);

    c.nodeValue._monitor = 2;
    c.nodeValue.move_resize_frame(true, 6100, 100, 800, 600);
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 2, c.nodeValue);
    flush();
    expect(c.nodeValue.get_frame_rect().x).toBe(6100);

    const metaC = c.nodeValue;
    settle();
    const moved = tree.findNode(metaC);
    expect(monitorOf(moved)).toBe("mo2ws0");
    expect(moved.nodeValue.get_frame_rect().x).toBeGreaterThanOrEqual(GHOST_SIDE.x);
  });

  it("keeps 15 seconds for a dock that woke from a lock, past the grace too", () => {
    const unlockedAt = Date.now();
    Main.sessionMode.isLocked = true;
    change([WIDE], 0, [0, 0, 0]);
    expect(settleTimer().interval).toBe(15000);
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();

    const clock = vi.spyOn(Date, "now").mockReturnValue(unlockedAt + 31000);
    change([WIDE, SIDE], 0, [0, 0, 1]);
    expect(settleTimer().interval).toBe(15000);
    clock.mockRestore();
  });
});
