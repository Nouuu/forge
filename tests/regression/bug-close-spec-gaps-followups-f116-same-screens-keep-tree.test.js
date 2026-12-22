import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { LAYOUT_TYPES } from "../../lib/extension/tree.js";
import { Logger } from "../../lib/shared/logger.js";
import {
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
  createWindowNode,
  createContainerNode,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F116 (live 2026-11-11 and 2026-11-17): after a dock flap the
 * same two screens came back in another form and the tree still reloaded, which rebuilds
 * every split flat. On 2026-11-11 the 3440 and 2560 screens came back with their indices
 * swapped and the primary index 1 (at 15:24, and at 21:39 away from a lock); on
 * 2026-11-17 only the laptop panel moved, x 949 then 1043.
 *
 * Root cause: `_onMonitorsChanged` compares `_monitorSetKey()` (primary index, then each
 * monitor's rect in index order) with the key the tree was built for, and any difference
 * reloads. The tree's MONITOR nodes are named by index (`mo{m}ws{n}`), so a renumber
 * cannot simply be ignored: each node would render on the other screen. And Mutter emits
 * `window-entered-monitor` for every window inside the monitor change, before the shell's
 * `monitors-changed`, so away from a lock each window was re-homed by its new index into
 * the wrong node first.
 *
 * Fix: `_syncSameScreens`, first thing in `_onMonitorsChanged`, when every window already
 * reports its new index. "Moved" (same count, same primary index, same size at each
 * index) stores the live key; "renumbered" (the same distinct rects, the primary's rect
 * unchanged) renames each monitor node and `monitor-skip-tile` through the map and stores
 * the live key. Both need every tracked tiled window to report the mapped index, or the
 * settle decides (F140: Mutter sends a window to its preferred monitor, maybe another one).
 * Until `monitors-changed`
 * has run, a `window-entered-monitor` re-home waits while the live key differs.
 * `reloadTree` logs its reason, so a silent reload shows in the journal.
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

describe("close-spec-gaps-followups:F116: the same screens renumbered or moved keep the tree", () => {
  let ctx, tree, display, wm, reloadSpy;
  let column, a, b, c;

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

    // A VSPLIT column on the wide screen (index 0), one window on the side screen.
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

  function setScreens(geometries, primary) {
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_primary_monitor.mockReturnValue(primary);
  }

  // Mutter updates each window inside the change, then the shell signals.
  function monitorsChange(newIndexOf) {
    for (const n of [a, b, c]) {
      n.nodeValue._monitor = newIndexOf(n);
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", n.nodeValue._monitor, n.nodeValue);
    }
    wm._onMonitorsChanged();
    flush();
  }

  const renumber = () => setScreens([SIDE, WIDE], 1);
  const wideIndex = (n) => (n === c ? 0 : 1);
  const monitorOf = (n) => tree.findAncestorMonitor(n).nodeValue;

  it("keeps the tree when the screens come back renumbered, away from a lock", () => {
    renumber();
    monitorsChange(wideIndex);

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(monitorOf(a)).toBe("mo1ws0");
    expect(monitorOf(c)).toBe("mo0ws0");
    expect(column.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(column.childNodes).toEqual([a, b]);
    expect(wm._monitorKey).toBe(wm._monitorSetKey());

    wm.renderTree("after");
    flush();
    expect(a.rect.x + a.rect.width).toBeLessThanOrEqual(WIDE.width);
    expect(c.rect.x).toBeGreaterThanOrEqual(SIDE.x);
  });

  it("keeps the tree when the screens come back renumbered near a lock", () => {
    Main.sessionMode.isLocked = true;
    renumber();
    monitorsChange(wideIndex);

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(monitorOf(a)).toBe("mo1ws0");

    // The F78 settle the enters armed ends in a render, not a reload.
    Main.sessionMode.isLocked = false;
    timers = timers.filter((t) => t.cb());
    flush();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(column.childNodes).toEqual([a, b]);
  });

  it("keeps the tree when a screen only moved, and leaves the flux gate open", () => {
    const moved = { ...SIDE, x: SIDE.x + 100 };
    setScreens([WIDE, moved], 0);
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
    monitorsChange((n) => (n === c ? 1 : 0));

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(wm._monitorKey).toBe(wm._monitorSetKey());
    expect(wm._monitorsInFlux()).toBe(false);

    wm.renderTree("after");
    flush();
    expect(c.rect.x).toBeGreaterThanOrEqual(moved.x);
  });

  it("does not follow the geometry when the windows say otherwise", () => {
    renumber();
    monitorsChange((n) => (n === c ? 1 : 0));

    // close-spec-gaps-followups:F140: refused now, decided on the rects once settled.
    expect(monitorOf(c)).toBe("mo1ws0");
    expect(wm._monitorSettleId).toBeTruthy();
  });

  it("holds an enter re-home until monitors-changed has classified the set", () => {
    renumber();
    a.nodeValue._monitor = 1;
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 1, a.nodeValue);

    expect(a.parentNode).toBe(column);
    expect(monitorOf(a)).toBe("mo0ws0");
  });

  it("re-homes at once a window moved to the other screen while the set is the same", () => {
    c.nodeValue._monitor = 0;
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 0, c.nodeValue);

    expect(monitorOf(c)).toBe("mo0ws0");
  });

  it("renumbers monitor-skip-tile with the screens", () => {
    ctx.settings.set_string("monitor-skip-tile", "1");
    renumber();
    monitorsChange(wideIndex);

    expect(ctx.settings.get_string("monitor-skip-tile")).toBe("0");
  });

  it("logs why a reload runs", () => {
    const debug = vi.spyOn(Logger, "debug");
    display.get_n_monitors.mockReturnValue(1);
    wm._onMonitorsChanged();
    timers.forEach((t) => t.cb());

    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/^reload tree from monitors-changed/));
    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/differs from .*, reload$/));
  });
});
