import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { LAYOUT_TYPES, NODE_TYPES } from "../../lib/extension/tree.js";
import {
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
  createWindowNode,
  createContainerNode,
  createMockWindow,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

vi.mock("../../lib/extension/indicator.js", () => ({
  FeatureIndicator: class FeatureIndicator {
    quickSettingsItems = [];
    destroy() {}
  },
  FeatureMenuToggle: vi.fn(function FeatureMenuToggle() {
    this.destroy = vi.fn();
  }),
}));

import ForgeExtension from "../../extension.js";

/**
 * close-spec-gaps-followups:F78 (live, 2026-10-31, laptop lid closed, two monitors on a
 * DisplayPort MST dock): after a lock with the screens off, every tab group and window
 * position was back to a flat layout. While the screens woke up, the dock dropped and
 * restored its link three times in 25 seconds (kernel `DM_MST: stopping TM` / `starting
 * TM`), once more 2 seconds after the unlock, so the monitor set went from two monitors to
 * the built-in display alone and back.
 *
 * Root cause: `_onMonitorsChanged` reloads the whole tree as soon as the set differs from
 * the one the tree was built for, and the reload records the new set. The first reload ran
 * on the transient set and rebuilt every window flat, the next ones compared against that
 * transient set and reloaded again; the reload restores stacked and tabbed groups, never a
 * split outside them, and snapshots a tree already flattened. Meanwhile each
 * `window-entered-monitor` re-homed the windows Mutter moved one by one.
 *
 * Fix: while the session is locked and for 30 seconds after the unlock, a changed set
 * reloads only once it has held for 15 seconds (unlocked; the dock dropped its link about
 * every 11 seconds, so 3 seconds fired between drops), a set that comes back only
 * renders (the render puts every window back where the tree has it), and the re-homes of
 * windows Mutter moved wait. Away from a lock a change applied at once until F139, which
 * waits 5 seconds there: see that test for why a window moved to a new monitor still stays.
 *
 * Review of the first version: the guard also blocked the settled reload's own re-homes
 * (reloadTree records the new set after re-tracking), so only a `window-entered-monitor`
 * waits; the idle workspace reconcile waits too (Mutter flips a window's workspace when it
 * crosses to or from the primary under workspaces-only-on-primary). Deferring every change,
 * not only the ones near a lock, snapped back a window moved within 3 seconds of a plug.
 * On the return Mutter flips workspaces before the shell signals, so the settle stays armed
 * until the set has held: a reconcile queued by that burst waits, and a window Mutter has
 * not moved back yet keeps its group.
 */
let timers, pending, nextId;
const realIdleAdd = GLib.idle_add;
const realTimeoutAdd = GLib.timeout_add;
const realSourceRemove = GLib.Source.remove;

function installClock() {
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
}

function restoreClock() {
  GLib.idle_add = realIdleAdd;
  GLib.timeout_add = realTimeoutAdd;
  GLib.Source.remove = realSourceRemove;
  Main.sessionMode.isLocked = false;
}

function flush() {
  while (pending.length) pending.shift()();
}

// The timers as GLib would run them: true keeps a timer armed.
function fireTimers() {
  timers = timers.filter((t) => t.cb());
}

describe("close-spec-gaps-followups:F78: a monitor set that drops and returns keeps the layout", () => {
  let ctx, tree, display, wm, reloadSpy;
  let column, a, b, group, c, d;

  beforeEach(() => {
    installClock();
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
    restoreClock();
    ctx.cleanup();
  });

  const lock = () => (Main.sessionMode.isLocked = true);
  function unlock() {
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
  }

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

  it("keeps every group when a monitor drops and returns under the lock", () => {
    lock();
    dropMonitor1();
    restoreMonitor1();
    unlock();
    fireTimers();
    flush();

    expect(reloadSpy).not.toHaveBeenCalled();
    expectLayoutKept();
  });

  it("keeps every group through three drops, the last one after the unlock", () => {
    lock();
    dropMonitor1();
    restoreMonitor1();
    dropMonitor1();
    restoreMonitor1();
    unlock();
    dropMonitor1();
    restoreMonitor1();
    fireTimers();
    flush();

    expect(reloadSpy).not.toHaveBeenCalled();
    expectLayoutKept();
  });

  it("keeps every group when Mutter moves one tab back before the other", () => {
    lock();
    display.get_n_monitors.mockReturnValue(1);
    for (const n of [c, d]) {
      n.nodeValue._monitor = 0;
      wm._queueWindowHomeReconcile();
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", 0, n.nodeValue);
    }
    wm._onMonitorsChanged();
    flush();

    // The return: Mutter moves c back (workspace-changed, then window-entered-monitor);
    // d still reports the primary when the shell signals.
    display.get_n_monitors.mockReturnValue(2);
    c.nodeValue._monitor = 1;
    wm._queueWindowHomeReconcile();
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 1, c.nodeValue);
    wm._onMonitorsChanged();
    flush();
    d.nodeValue._monitor = 1;
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 1, d.nodeValue);
    unlock();
    fireTimers();
    flush();

    expect(reloadSpy).not.toHaveBeenCalled();
    expectLayoutKept();
  });

  it("keeps settling a dock that still drops after the grace", () => {
    const unlockedAt = Date.now();
    lock();
    dropMonitor1();
    unlock();
    const clock = vi.spyOn(Date, "now").mockReturnValue(unlockedAt + 31000);

    restoreMonitor1();
    dropMonitor1();

    expect(reloadSpy).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  it("applies a change after the short settle once the grace after an unlock is over", () => {
    const unlockedAt = Date.now();
    wm.noteUnlock();
    const clock = vi.spyOn(Date, "now").mockReturnValue(unlockedAt + 31000);

    dropMonitor1();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(timers.find((t) => t.id === wm._monitorSettleId).interval).toBe(5000);
    fireTimers();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it("reloads once when the new set holds after the unlock", () => {
    lock();
    dropMonitor1();
    unlock();
    expect(reloadSpy).not.toHaveBeenCalled();

    fireTimers();
    flush();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith("monitors-changed");
  });

  it("waits for the unlock before reloading", () => {
    lock();
    dropMonitor1();
    fireTimers();
    flush();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(timers.find((t) => t.id === wm._monitorSettleId).interval).toBe(15000);

    Main.sessionMode.isLocked = false;
    fireTimers();
    flush();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("applies a change after the short settle away from a lock", () => {
    dropMonitor1();
    fireTimers();

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(wm._monitorSettleId).toBeFalsy();
  });

  it("re-homes a window moved to another monitor at once away from a lock", () => {
    c.nodeValue._monitor = 0;
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 0, c.nodeValue);

    expect(tree.findNode("mo0ws0").contains(c)).toBe(true);
  });
});

describe("close-spec-gaps-followups:F78: the settled reload still re-homes every window", () => {
  let ctx, display, wm, w;

  function setup(monitorCount) {
    installClock();
    ctx = createWindowManagerFixture({
      globals: { display: { monitorCount }, workspaceManager: { workspaceCount: 2 } },
    });
    display = ctx.display;
    wm = ctx.windowManager;
  }

  function mk(id, monitor, ws) {
    return createMockWindow({
      id,
      monitor,
      workspace: ctx.workspaces[ws],
      rect: new Rectangle({ x: monitor * 1920, y: 0, width: 800, height: 600 }),
    });
  }

  function homeOf(meta) {
    let p = ctx.tree.findNode(meta)?.parentNode;
    while (p && p.nodeType !== NODE_TYPES.MONITOR) p = p.parentNode;
    return p?.nodeValue;
  }

  function prime() {
    display.get_tab_list.mockReturnValue(w);
    wm.reloadTree("prime");
    flush();
  }

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("homes each window on its workspace after an unplug under the lock", () => {
    setup(2);
    w = [mk(1, 0, 0), mk(2, 1, 0), mk(3, 0, 1), mk(4, 1, 1)];
    prime();
    expect(w.map(homeOf)).toEqual(["mo0ws0", "mo1ws0", "mo0ws1", "mo1ws1"]);

    Main.sessionMode.isLocked = true;
    display.get_n_monitors.mockReturnValue(1);
    w[1]._monitor = 0;
    w[3]._monitor = 0;
    wm._onMonitorsChanged();
    flush();
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
    fireTimers();
    flush();

    expect(w.map(homeOf)).toEqual(["mo0ws0", "mo0ws0", "mo0ws1", "mo0ws1"]);
    expect(wm._monitorSettleId).toBeFalsy();
  });

  it("homes a window on the plugged monitor after a plug under the lock", () => {
    setup(1);
    w = [mk(1, 0, 0), mk(2, 0, 1)];
    prime();

    Main.sessionMode.isLocked = true;
    display.get_n_monitors.mockReturnValue(2);
    w[1]._monitor = 1;
    wm._onMonitorsChanged();
    flush();
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
    fireTimers();
    flush();

    expect(w.map(homeOf)).toEqual(["mo0ws0", "mo1ws1"]);
  });

  it("leaves the workspace reconcile to the settled set", () => {
    setup(2);
    w = [mk(1, 0, 0), mk(2, 1, 0)];
    prime();

    // Under the lock Mutter moves monitor 1's window to the primary, then flips its workspace.
    Main.sessionMode.isLocked = true;
    display.get_n_monitors.mockReturnValue(1);
    w[1]._monitor = 0;
    wm._reconcileWindowHomes();
    expect(homeOf(w[1])).toBe("mo1ws0");

    // The set comes back; Mutter leaves the window on the primary, the tree keeps its place.
    display.get_n_monitors.mockReturnValue(2);
    wm._onMonitorsChanged();
    flush();
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
    fireTimers();
    flush();
    expect(homeOf(w[1])).toBe("mo1ws0");
    expect(wm._monitorSettleId).toBeFalsy();
  });
});

describe("close-spec-gaps-followups:F78: the extension tells the window manager about an unlock", () => {
  let ext;

  beforeEach(() => {
    ext = new ForgeExtension();
    ext.keybindings = { enable: vi.fn(), disable: vi.fn() };
    ext.extWm = { noteLock: vi.fn(), noteUnlock: vi.fn() };
  });

  it("notes a lock followed by the user session, once", () => {
    ext._onSessionModeChanged({ currentMode: "user" });
    expect(ext.extWm.noteUnlock).not.toHaveBeenCalled();

    ext._onSessionModeChanged({ currentMode: "unlock-dialog", parentMode: "user" });
    ext._onSessionModeChanged({ currentMode: "unlock-dialog", parentMode: "user" });
    expect(ext.extWm.noteLock).toHaveBeenCalledTimes(1);
    ext._onSessionModeChanged({ currentMode: "user" });
    ext._onSessionModeChanged({ currentMode: "user" });

    expect(ext.extWm.noteUnlock).toHaveBeenCalledTimes(1);
  });
});
