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
 * close-spec-gaps-followups:F146 (live 2026-12-22 13:51:22, build d7ae028): the 4K is
 * unplugged, and for the 15 seconds of the settle the tab bar of the group on the laptop
 * panel is gone. The panel moved from 598,1728 to 0,0, and the container kept its rect at
 * y 1761, below the 1200 px screen left.
 *
 * Root cause: F118 held the whole render while a settle waits, so nothing followed the screens
 * that stayed.
 *
 * Fix: during the settle the render places the monitors it can recognise, by a size that is
 * unique in both sets, at their live index, and only the windows that already are on that
 * screen. The bars of the other monitors are hidden. Two screens of one size are not guessed.
 */
const PANEL_BELOW = { x: 598, y: 1728, width: 1920, height: 1200 };
const PANEL_ALONE = { x: 0, y: 0, width: 1920, height: 1200 };
const WIDE = { x: 0, y: 0, width: 3072, height: 1728 };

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

describe("close-spec-gaps-followups:F146: a settle still places the screens it knows", () => {
  let ctx, tree, display, wm, panel, wide, a, b, c, d;

  function setScreens(geometries, primary = 0) {
    display.get_n_monitors.mockReturnValue(geometries.length);
    display.get_monitor_geometry.mockImplementation((i) => new Rectangle(geometries[i]));
    display.get_primary_monitor.mockReturnValue(primary);
    display.get_monitor_index_for_rect.mockImplementation(({ x, y }) =>
      geometries.findIndex((g) => x >= g.x && x < g.x + g.width && y >= g.y && y < g.y + g.height)
    );
  }

  function build(geometries, panelIndex, wideIndex) {
    ctx = createWindowManagerFixture({
      globals: {
        display: { monitorCount: geometries.length, monitorGeometries: geometries },
        workspaceManager: { workspaceCount: 1 },
      },
      settings: { "showtab-decoration-enabled": true, "tabbed-tiling-mode-enabled": true },
    });
    tree = ctx.tree;
    display = ctx.display;
    wm = ctx.windowManager;
    setScreens(geometries);
    wm.reloadTree("prime");
    flush();
    const group = (index, ids) => {
      const { monitor } = getWorkspaceAndMonitor(ctx, 0, index);
      const con = createContainerNode(monitor, LAYOUT_TYPES.TABBED);
      const nodes = ids.map(
        (id) => createWindowNode(tree, con, { windowOverrides: { id, monitor: index } }).nodeWindow
      );
      return [con, ...nodes];
    };
    [panel, a, b] = group(panelIndex, ["a", "b"]);
    [wide, c, d] = group(wideIndex, ["c", "d"]);
    wm.renderTree("setup");
    flush();
  }

  // Mutter moves the windows, then the shell signals.
  function change(geometries, where, primary = 0) {
    setScreens(geometries, primary);
    for (const [n, monitor, x, y] of where) {
      n.nodeValue._monitor = monitor;
      n.nodeValue.move_resize_frame(false, x, y, 700, 500);
    }
    wm._onMonitorsChanged();
    flush();
  }

  const frame = (n) => {
    const { x, y, width, height } = n.nodeValue.get_frame_rect();
    return { x, y, width, height };
  };

  beforeEach(() => installClock());

  afterEach(() => {
    restoreClock();
    ctx.cleanup();
  });

  it("keeps the tab bar on the panel that stays when the other screen is unplugged", () => {
    build([PANEL_BELOW, WIDE], 0, 1);
    expect(panel.rect.y).toBeGreaterThanOrEqual(PANEL_BELOW.y);

    change(
      [PANEL_ALONE],
      [
        [a, 0, 0, 0],
        [b, 0, 0, 0],
        [c, 0, 300, 300],
        [d, 0, 300, 300],
      ]
    );

    expect(wm._monitorSettleId).toBeTruthy();
    expect(panel.rect.y).toBeLessThan(PANEL_ALONE.height);
    expect(panel.decoration.visible).toBe(true);
    expect(frame(a).width).toBeGreaterThan(1800);
  });

  it("leaves the windows of the lost screen alone and hides its bar", () => {
    build([PANEL_BELOW, WIDE], 0, 1);
    change(
      [PANEL_ALONE],
      [
        [a, 0, 0, 0],
        [b, 0, 0, 0],
        [c, 0, 300, 300],
        [d, 0, 300, 300],
      ]
    );

    expect(frame(c)).toEqual({ x: 300, y: 300, width: 700, height: 500 });
    expect(wide.decoration.visible).toBe(false);
  });

  it("finds the panel under its new number", () => {
    // The 4K held index 0; the panel alone takes it.
    build([WIDE, PANEL_BELOW], 1, 0);
    change(
      [PANEL_ALONE],
      [
        [a, 0, 0, 0],
        [b, 0, 0, 0],
        [c, 0, 300, 300],
        [d, 0, 300, 300],
      ]
    );

    expect(panel.decoration.visible).toBe(true);
    expect(wide.decoration.visible).toBe(false);
    expect(panel.rect.y).toBeLessThan(PANEL_ALONE.height);
    expect(frame(a).width).toBeGreaterThan(1800);
    expect(frame(c)).toEqual({ x: 300, y: 300, width: 700, height: 500 });
  });

  it("does not pull back a window Mutter sent to the screen that returned", () => {
    build([PANEL_BELOW, WIDE], 0, 1);
    change(
      [PANEL_ALONE],
      [
        [a, 0, 0, 0],
        [b, 0, 0, 0],
        [c, 0, 300, 300],
        [d, 0, 300, 300],
      ]
    );
    display.get_tab_list.mockReturnValue([a, b, c, d].map((n) => n.nodeValue));
    timers = timers.filter((t) => t.cb());
    flush();
    const back = c.nodeValue;

    setScreens([PANEL_BELOW, WIDE]);
    back._monitor = 1;
    back.move_resize_frame(false, 500, 400, 700, 500);
    wm._onMonitorsChanged();
    flush();

    expect(wm._monitorSettleId).toBeTruthy();
    expect(back.get_frame_rect().x).toBe(500);
    expect(back.get_frame_rect().y).toBe(400);
  });

  it("does not guess between two screens of one size", () => {
    const LEFT = { x: 0, y: 0, width: 2560, height: 1440 };
    const RIGHT = { x: 2560, y: 0, width: 2560, height: 1440 };
    build([LEFT, RIGHT], 0, 1);
    change(
      [LEFT],
      [
        [a, 0, 10, 10],
        [b, 0, 10, 10],
        [c, 0, 300, 300],
        [d, 0, 300, 300],
      ]
    );

    expect(frame(a)).toEqual({ x: 10, y: 10, width: 700, height: 500 });
  });
});
