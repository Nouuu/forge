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

/**
 * close-spec-gaps-followups:F78 (live, 2026-10-31, laptop lid closed, two monitors on a
 * DisplayPort MST dock): after a lock with the screens off, every tab group and window
 * position was back to a flat layout. While the screens woke up, the dock dropped and
 * restored its link three times in 25 seconds (kernel `DM_MST: stopping TM` / `starting
 * TM`), so the monitor set went from two monitors to the built-in display alone and back.
 *
 * Root cause: `_onMonitorsChanged` reloads the whole tree as soon as the set differs from
 * the one the tree was built for, and the reload records the new set. The first reload ran
 * on the transient set and rebuilt every window flat, the next ones compared against that
 * transient set and reloaded again; the reload restores stacked and tabbed groups, never a
 * split outside them, and snapshots a tree already flattened. Meanwhile each `window-entered-monitor` re-homed the
 * windows Mutter moved to the remaining display one by one, splitting their groups.
 *
 * Fix: while the live set differs from the tree's, re-homes wait and the reload is
 * deferred until the set holds still (and the session is unlocked). A set that comes back
 * to the tree's only renders; a set that settles on something else reloads once.
 */
describe("close-spec-gaps-followups:F78: a monitor set that drops and returns keeps the layout", () => {
  let ctx, tree, display, wm, reloadSpy, timers;
  const realIdleAdd = GLib.idle_add;
  const realTimeoutAdd = GLib.timeout_add;
  const realSourceRemove = GLib.Source.remove;
  let pending, nextId;

  function flush() {
    while (pending.length) pending.shift()();
  }

  // The settle timer as GLib would run it: true keeps it armed.
  function fireTimers() {
    timers = timers.filter((t) => t.cb());
  }

  let column, a, b, group, c, d;

  beforeEach(() => {
    pending = [];
    timers = [];
    nextId = 1;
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
    ctx = createWindowManagerFixture({
      globals: { display: { monitorCount: 2 }, workspaceManager: { workspaceCount: 1 } },
    });
    tree = ctx.tree;
    display = ctx.display;
    wm = ctx.windowManager;
    wm.reloadTree("prime");
    flush();

    // A VSPLIT column on monitor 0, a tab group on monitor 1.
    const { monitor: mo0 } = getWorkspaceAndMonitor(ctx, 0, 0);
    const { monitor: mo1 } = getWorkspaceAndMonitor(ctx, 0, 1);
    column = createContainerNode(mo0, LAYOUT_TYPES.VSPLIT);
    a = createWindowNode(tree, column, { windowOverrides: { id: "a", monitor: 0 } }).nodeWindow;
    b = createWindowNode(tree, column, { windowOverrides: { id: "b", monitor: 0 } }).nodeWindow;
    group = createContainerNode(mo1, LAYOUT_TYPES.TABBED);
    c = createWindowNode(tree, group, { windowOverrides: { id: "c", monitor: 1 } }).nodeWindow;
    d = createWindowNode(tree, group, { windowOverrides: { id: "d", monitor: 1 } }).nodeWindow;

    reloadSpy = vi.spyOn(wm, "reloadTree");
  });

  afterEach(() => {
    GLib.idle_add = realIdleAdd;
    GLib.timeout_add = realTimeoutAdd;
    GLib.Source.remove = realSourceRemove;
    Main.sessionMode.isLocked = false;
    ctx.cleanup();
  });

  // Mutter moves the windows of a monitor that leaves, then the shell signals.
  function dropMonitor1() {
    display.get_n_monitors.mockReturnValue(1);
    for (const n of [c, d]) {
      n.nodeValue._monitor = 0;
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", 0, n.nodeValue);
    }
    wm._onMonitorsChanged();
    flush();
  }

  function restoreMonitor1() {
    display.get_n_monitors.mockReturnValue(2);
    for (const n of [c, d]) {
      n.nodeValue._monitor = 1;
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", 1, n.nodeValue);
    }
    wm._onMonitorsChanged();
    flush();
  }

  function expectLayoutKept() {
    expect(column.childNodes).toEqual([a, b]);
    expect(column.layout).toBe(LAYOUT_TYPES.VSPLIT);
    expect(group.childNodes).toEqual([c, d]);
    expect(group.layout).toBe(LAYOUT_TYPES.TABBED);
    expect(group.parentNode).toBe(tree.findNode("mo1ws0"));
  }

  it("keeps every group when a monitor drops and returns", () => {
    dropMonitor1();
    restoreMonitor1();
    fireTimers();
    flush();

    expect(reloadSpy).not.toHaveBeenCalled();
    expectLayoutKept();
  });

  it("keeps every group through three drops in a row", () => {
    for (let i = 0; i < 3; i++) {
      dropMonitor1();
      restoreMonitor1();
    }
    fireTimers();
    flush();

    expect(reloadSpy).not.toHaveBeenCalled();
    expectLayoutKept();
  });

  it("reloads once when the new set holds", () => {
    dropMonitor1();
    expect(reloadSpy).not.toHaveBeenCalled();

    fireTimers();
    flush();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith("monitors-changed");
  });

  it("waits for the unlock before reloading", () => {
    Main.sessionMode.isLocked = true;
    dropMonitor1();
    fireTimers();
    flush();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);

    Main.sessionMode.isLocked = false;
    fireTimers();
    flush();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });
});
