import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { WINDOW_MODES } from "../../lib/extension/window.js";
import { NODE_TYPES, LAYOUT_TYPES } from "../../lib/extension/tree.js";
import {
  createMockWindow,
  createWindowManagerFixture,
  createContainerNode,
} from "../mocks/helpers/index.js";
import { MotionDirection, Rectangle } from "../mocks/gnome/Meta.js";

/**
 * close-spec-gaps-followups:F76 (keyboard moves; ruled 2026-11-17): a keyboard Move put
 * both the column it left and the column it joined back to equal shares, while a drop of
 * the same window keeps the user's sizes since 2026-11-03.
 *
 * Root cause: `Tree._finishMove`, the epilogue of every structural keyboard move, called
 * `resetSiblingPercent` on the source and on the target container. A reorder inside one
 * container (the edge-wrap or the monitor branch of `Tree.move`) reset that container too.
 *
 * Fix: the drop rule. The source redistributes in proportion, the target keeps its sizes
 * and the moved window gets a fair share through `insertChildPercent`; a reorder inside
 * one container writes no percent, so the moved window keeps its own.
 */
describe("close-spec-gaps-followups:F76: a keyboard Move keeps the user's sizes", () => {
  let ctx, mo0;

  function win(id, parent, percent) {
    const metaWindow = createMockWindow({
      id,
      rect: new Rectangle({ x: 0, y: 0, width: 480, height: 1080 }),
    });
    const node = ctx.tree.createNode(parent.nodeValue, NODE_TYPES.WINDOW, metaWindow);
    node.mode = WINDOW_MODES.TILE;
    if (percent) node.percent = percent;
    return node;
  }

  function expectPercents(node, expected) {
    const got = node.childNodes.map((n) => n.percent);
    expect(got).toHaveLength(expected.length);
    got.forEach((p, i) => expect(p).toBeCloseTo(expected[i], 6));
  }

  function moveTo(node, next, direction) {
    vi.spyOn(ctx.tree, "next").mockReturnValue(next);
    ctx.tree.move(node, direction);
  }

  beforeEach(() => {
    ctx = createWindowManagerFixture();
    mo0 = ctx.tree.findNode("mo0ws0");
    mo0.layout = LAYOUT_TYPES.HSPLIT;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.cleanup();
  });

  it("keeps both columns' proportions when a window moves from one to the other", () => {
    const source = createContainerNode(mo0, LAYOUT_TYPES.VSPLIT);
    win("S1", source, 0.6);
    const moved = win("S2", source, 0.2);
    win("S3", source, 0.2);
    const target = createContainerNode(mo0, LAYOUT_TYPES.VSPLIT);
    const t1 = win("T1", target, 0.5);
    const t2 = win("T2", target, 0.25);
    const t3 = win("T3", target, 0.25);

    moveTo(moved, t2, MotionDirection.RIGHT);

    expect(target.childNodes).toEqual([t1, moved, t2, t3]);
    expect(moved.percent).toBeCloseTo(0.25, 6);
    expect(t1.percent / t2.percent).toBeCloseTo(2, 6);
    expect(t2.percent / t3.percent).toBeCloseTo(1, 6);
    expect(target.childNodes.reduce((s, n) => s + n.percent, 0)).toBeCloseTo(1, 6);
    expectPercents(source, [0.75, 0.25]);
  });

  it("keeps every size when the monitor branch reorders inside one container", () => {
    const a = win("A", mo0, 0.5);
    const b = win("B", mo0, 0.3);
    const c = win("C", mo0, 0.2);

    moveTo(c, mo0, MotionDirection.LEFT);

    expect(mo0.childNodes).toEqual([c, a, b]);
    expectPercents(mo0, [0.2, 0.5, 0.3]);
  });

  it("keeps every size when an edge-wrap reorders inside one container", () => {
    const a = win("A", mo0, 0.5);
    const b = win("B", mo0, 0.3);
    const c = win("C", mo0, 0.2);

    moveTo(b, -1, MotionDirection.RIGHT);

    expect(mo0.childNodes).toEqual([a, c, b]);
    expectPercents(mo0, [0.5, 0.2, 0.3]);
  });
});
