import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
  createWindowNode,
} from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F117 (live 2026-12-03): after a resume the dock came back at
 * 09:35:31 and its monitors did not change again, yet the F78 settle ran 60 seconds and
 * two drags in three to the other screen snapped back until the reload at 09:36:30. No
 * monitors-changed render happened after 09:35:33: every "settling" line came with a
 * workspace reconcile, a window-entered-monitor or the end of a drag.
 *
 * Root cause: a `window-entered-monitor` re-home held by the settle
 * (`updateMetaWorkspaceMonitor`) and a held reconcile (`_reconcileWindowHomes`) called
 * `_armMonitorSettle()`, which restarts the 15 seconds. Each drag of the user restarted
 * it, and while it ran the drag was held and the next render put the window back.
 *
 * Fix: only `_onMonitorsChanged` arms or re-arms the settle; a held re-home or reconcile
 * waits without touching it, so the settle ends 15 seconds after the last real change.
 */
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

describe("close-spec-gaps-followups:F117: held moves do not extend the monitor settle", () => {
  let ctx, display, wm, reloadSpy, c;

  beforeEach(() => {
    installClock();
    ctx = createWindowManagerFixture({
      globals: { display: { monitorCount: 2 }, workspaceManager: { workspaceCount: 1 } },
    });
    display = ctx.display;
    wm = ctx.windowManager;
    wm.reloadTree("prime");
    flush();
    const { monitor: mo1 } = getWorkspaceAndMonitor(ctx, 0, 1);
    mo1.layout = LAYOUT_TYPES.HSPLIT;
    c = createWindowNode(ctx.tree, mo1, { windowOverrides: { id: "c", monitor: 1 } }).nodeWindow;
    reloadSpy = vi.spyOn(wm, "reloadTree");

    // Near a lock the dock comes back as another set: the settle starts.
    Main.sessionMode.isLocked = true;
    display.get_monitor_geometry.mockImplementation(
      (i) => new Rectangle({ x: i * 3072, y: 0, width: 3072, height: 1728 })
    );
    wm._onMonitorsChanged();
    flush();
  });

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("keeps the settle a real change armed when the user drags windows meanwhile", () => {
    const settle = wm._monitorSettleId;
    expect(settle).toBeTruthy();

    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
    for (let i = 0; i < 3; i++) {
      c.nodeValue._monitor = i % 2;
      wm.updateMetaWorkspaceMonitor("window-entered-monitor", i % 2, c.nodeValue);
      wm._reconcileWindowHomes();
    }

    expect(wm._monitorSettleId).toBe(settle);
  });

  it("ends 15 s after the last real change and reloads for the new set", () => {
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
    c.nodeValue._monitor = 0;
    wm.updateMetaWorkspaceMonitor("window-entered-monitor", 0, c.nodeValue);
    wm._reconcileWindowHomes();

    timers = timers.filter((t) => t.cb());
    flush();

    expect(reloadSpy).toHaveBeenCalledWith("monitors-changed");
  });

  it("restarts the settle on another real change", () => {
    const settle = wm._monitorSettleId;
    display.get_monitor_geometry.mockImplementation(
      (i) => new Rectangle({ x: i * 2560, y: 0, width: 2560, height: 1440 })
    );
    wm._onMonitorsChanged();

    expect(wm._monitorSettleId).not.toBe(settle);
  });
});
