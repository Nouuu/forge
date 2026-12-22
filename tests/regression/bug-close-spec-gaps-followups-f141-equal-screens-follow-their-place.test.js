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
 * close-spec-gaps-followups:F141 (iteration 1 review, by code trace): a laptop with two equal
 * external screens. A dock restores the externals in the other index order, places kept, and
 * every window of one screen moves to the other.
 *
 * Root cause: `_syncSameScreens` classified the set as "moved" first, by size at each index.
 * Two equal screens that trade numbers pass that test, so the identity map won and the
 * renumber map was never tried: refused by the windows at the signal, accepted without them
 * at the end of the settle (F140).
 *
 * Fix: build both maps. At the signal the windows choose. Once settled the rects do, so the
 * renumber map wins when there is one. The user swapping two equal screens in Settings gives
 * the same key, and there the windows agree with the identity map.
 */
const LAPTOP = { x: 0, y: 0, width: 1920, height: 1200 };
const LEFT = { x: 1920, y: 0, width: 2560, height: 1440 };
const RIGHT = { x: 4480, y: 0, width: 2560, height: 1440 };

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

describe("close-spec-gaps-followups:F141: equal screens that trade numbers keep their windows", () => {
  let ctx, tree, display, wm, reloadSpy, column, a, b, c;

  function setScreens(geometries, primary = 0) {
    display.get_n_monitors.mockReturnValue(geometries.length);
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_primary_monitor.mockReturnValue(primary);
    display.get_monitor_index_for_rect.mockImplementation(({ x }) =>
      geometries.findIndex((g) => x >= g.x && x < g.x + g.width)
    );
  }

  function change(geometries, monitorOfEach) {
    setScreens(geometries);
    [a, b, c].forEach((n, i) => (n.nodeValue._monitor = monitorOfEach[i]));
    wm._onMonitorsChanged();
    flush();
  }

  function settle() {
    timers = timers.filter((t) => t.cb());
    flush();
  }

  const monitorOf = (n) => tree.findAncestorMonitor(n).nodeValue;

  beforeEach(() => {
    installClock();
    ctx = createWindowManagerFixture({
      globals: {
        display: { monitorCount: 3, monitorGeometries: [LAPTOP, LEFT, RIGHT] },
        workspaceManager: { workspaceCount: 1 },
      },
    });
    tree = ctx.tree;
    display = ctx.display;
    wm = ctx.windowManager;
    wm.reloadTree("prime");
    flush();
    const { monitor: left } = getWorkspaceAndMonitor(ctx, 0, 1);
    const { monitor: right } = getWorkspaceAndMonitor(ctx, 0, 2);
    column = createContainerNode(left, LAYOUT_TYPES.VSPLIT);
    a = createWindowNode(tree, column, { windowOverrides: { id: "a", monitor: 1 } }).nodeWindow;
    b = createWindowNode(tree, column, { windowOverrides: { id: "b", monitor: 1 } }).nodeWindow;
    c = createWindowNode(tree, right, { windowOverrides: { id: "c", monitor: 2 } }).nodeWindow;
    ctx.settings.set_string("monitor-skip-tile", "");
    reloadSpy = vi.spyOn(wm, "reloadTree");
  });

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("follows the new numbers at once when the windows report them", () => {
    change([LAPTOP, RIGHT, LEFT], [2, 2, 1]);

    expect(wm._monitorSettleId).toBeFalsy();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(monitorOf(a)).toBe("mo2ws0");
    expect(monitorOf(c)).toBe("mo1ws0");
  });

  it("keeps each layout in its place once settled, wherever Mutter left the windows", () => {
    change([LAPTOP, RIGHT, LEFT], [0, 0, 0]);
    settle();

    expect(reloadSpy).not.toHaveBeenCalled();
    expect(column.childNodes).toEqual([a, b]);
    expect(monitorOf(a)).toBe("mo2ws0");
    expect(a.nodeValue.get_frame_rect().x).toBe(LEFT.x);
    expect(c.nodeValue.get_frame_rect().x).toBe(RIGHT.x);
  });

  it("follows the screens the user swapped in Settings, where the windows keep their number", () => {
    change([LAPTOP, RIGHT, LEFT], [1, 1, 2]);

    expect(monitorOf(a)).toBe("mo1ws0");
    wm.renderTree("after");
    flush();
    expect(a.nodeValue.get_frame_rect().x).toBe(RIGHT.x);
  });
});
