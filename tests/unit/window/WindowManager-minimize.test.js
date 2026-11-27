import { describe, it, expect, beforeEach, vi } from "vitest";
import { NODE_TYPES, LAYOUT_TYPES } from "../../../lib/extension/tree.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  getWorkspaceAndMonitor,
} from "../../mocks/helpers/index.js";
import { Rectangle } from "../../mocks/gnome/Meta.js";
import { Bin } from "../../mocks/gnome/St.js";

/**
 * forge-4yl: the minimize and unminimize signal handlers shared near-identical
 * logic (find the focused node, reset its parent's sibling percents, re-render).
 * They were consolidated into _onMinimizeChange(reason, opts). These tests pin
 * the behavior:
 *  - both render with their reason
 *  - minimize hides borders and writes no percent (close-spec-gaps-followups:F76)
 *  - unminimize gives the window a fair share of its parent and does not hide borders
 */
describe("WindowManager - minimize/unminimize (_onMinimizeChange)", () => {
  let ctx;

  beforeEach(() => {
    ctx = createWindowManagerFixture();
  });

  const wm = () => ctx.windowManager;

  // monitor (grandparent) -> CON parent (HSPLIT) -> windows
  function buildParentWithWindows(count) {
    const { monitor: grandparent } = getWorkspaceAndMonitor(ctx);
    const parent = ctx.tree.createNode(grandparent.nodeValue, NODE_TYPES.CON, new Bin());
    parent.layout = LAYOUT_TYPES.HSPLIT;
    const windows = [];
    for (let i = 0; i < count; i++) {
      const meta = createMockWindow({
        rect: new Rectangle({ x: 0, y: 0, width: 960, height: 1080 }),
        workspace: ctx.workspaces[0],
      });
      const node = ctx.tree.createNode(parent.nodeValue, NODE_TYPES.WINDOW, meta);
      windows.push(node);
    }
    return { grandparent, parent, windows };
  }

  function focusOn(metaWindow) {
    global.display.get_focus_window.mockReturnValue(metaWindow);
  }

  it("minimize keeps the parent percents, hides borders, and renders with 'minimize'", () => {
    const { parent, windows } = buildParentWithWindows(2);
    // Minimize the focused window; a tiled sibling remains under the parent.
    windows[0].nodeValue.minimized = true;
    focusOn(windows[0].nodeValue);

    windows[1].percent = 0.7;
    windows[0].percent = 0.3;
    const hideSpy = vi.spyOn(wm().decorationManager, "hideWindowBorders");
    const renderSpy = vi.spyOn(wm(), "_renderWithFreezeState").mockImplementation(() => {});

    wm()._onMinimizeChange("minimize", { hideBorders: true });

    expect(hideSpy).toHaveBeenCalled();
    expect(parent.childNodes.map((n) => n.percent)).toEqual([0.3, 0.7]);
    expect(renderSpy).toHaveBeenCalledWith("minimize");
  });

  it("unminimize gives the window a fair share and renders without hiding borders", () => {
    const { parent, windows } = buildParentWithWindows(3);
    windows[0].percent = 0.2;
    windows[1].percent = 0.6;
    windows[2].percent = 0.2;
    focusOn(windows[0].nodeValue);

    const hideSpy = vi.spyOn(wm().decorationManager, "hideWindowBorders");
    const renderSpy = vi.spyOn(wm(), "_renderWithFreezeState").mockImplementation(() => {});

    wm()._onMinimizeChange("unminimize");

    expect(hideSpy).not.toHaveBeenCalled();
    expect(windows[0].percent).toBeCloseTo(1 / 3, 6);
    expect(windows[1].percent / windows[2].percent).toBeCloseTo(3, 6);
    expect(parent.childNodes.reduce((s, n) => s + n.percent, 0)).toBeCloseTo(1, 6);
    expect(renderSpy).toHaveBeenCalledWith("unminimize");
  });

  it("is a no-op (only renders) when there is no focused node", () => {
    focusOn(null);
    const resetSpy = vi.spyOn(ctx.tree, "resetSiblingPercent");
    const renderSpy = vi.spyOn(wm(), "_renderWithFreezeState").mockImplementation(() => {});

    wm()._onMinimizeChange("minimize", { hideBorders: true });

    expect(resetSpy).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledWith("minimize");
  });
});
