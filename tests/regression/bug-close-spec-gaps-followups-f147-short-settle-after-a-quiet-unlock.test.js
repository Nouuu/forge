import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import GLib from "gi://GLib";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { createWindowManagerFixture } from "../mocks/helpers/index.js";
import { Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F147 (live 2026-12-22 13:51:51, ruled the same day): a screen
 * plugged in 23 seconds after an unlock. The window that returned to it kept the size of the
 * other screen for 15 seconds, although no dock was flapping.
 *
 * Root cause: any change within 30 seconds of an unlock waited 15 seconds. That length is for a
 * dock that drops its screens every 11 seconds or so while it wakes from the lock (F78).
 *
 * Fix: 15 seconds only while locked, or when the set already changed since the last lock began.
 * The first change after a quiet unlock waits 5, and if it is the start of a flap the next one
 * waits 15.
 */
const WIDE = { x: 0, y: 0, width: 3072, height: 1728 };
const PANEL = { x: 598, y: 1728, width: 1920, height: 1200 };

describe("close-spec-gaps-followups:F147: a quiet unlock does not lengthen the settle", () => {
  const realTimeoutAdd = GLib.timeout_add;
  let ctx, wm, interval;

  function setScreens(geometries) {
    ctx.display.get_n_monitors.mockReturnValue(geometries.length);
    ctx.display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    wm._onMonitorsChanged();
  }

  const lock = () => {
    Main.sessionMode.isLocked = true;
    wm.noteLock();
  };
  const unlock = () => {
    Main.sessionMode.isLocked = false;
    wm.noteUnlock();
  };

  beforeEach(() => {
    let id = 1;
    GLib.timeout_add = (priority, ms) => {
      interval = ms;
      return id++;
    };
    ctx = createWindowManagerFixture({
      globals: {
        display: { monitorCount: 1, monitorGeometries: [PANEL] },
        workspaceManager: { workspaceCount: 1 },
      },
    });
    wm = ctx.windowManager;
    wm.reloadTree("prime");
  });

  afterEach(() => {
    GLib.timeout_add = realTimeoutAdd;
    Main.sessionMode.isLocked = false;
    ctx.cleanup();
  });

  it("waits 5 seconds for the first change after a lock that changed nothing", () => {
    lock();
    unlock();
    setScreens([PANEL, WIDE]);

    expect(interval).toBe(5000);
  });

  it("waits 15 seconds while locked, and after the unlock when the screens moved meanwhile", () => {
    lock();
    setScreens([PANEL, WIDE]);
    expect(interval).toBe(15000);

    wm._clearTimeoutId("_monitorSettleId");
    unlock();
    setScreens([WIDE]);
    expect(interval).toBe(15000);
  });

  it("waits 15 seconds from the second change of a flap that starts after the unlock", () => {
    lock();
    unlock();
    setScreens([PANEL, WIDE]);
    setScreens([WIDE]);

    expect(interval).toBe(15000);
  });

  it("forgets the changes of before the lock", () => {
    setScreens([PANEL, WIDE]);
    wm._clearTimeoutId("_monitorSettleId");
    lock();
    unlock();
    setScreens([WIDE]);

    expect(interval).toBe(5000);
  });
});
