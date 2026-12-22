"""Multi-monitor tiling E2E coverage (forge-a34.1).

Requires a dual-monitor session: run with FORGE_E2E_VIRTUAL_MONITORS=2 (e.g.
`make e2e-test-multimonitor`), which adds a second 1920x1080 virtual output in
start-user-session.sh. The test self-skips on single-monitor lanes so it is safe
in the default suite.
"""

import time

import pytest
from framework.constants import Timeout, Timing
from framework.wait import WaitTimeoutError, wait_for, wait_for_stable

# Second virtual monitor starts at x=1920 (monitors are 1920 wide, side by side).
MONITOR_1_X = 1920
REPLUG_DELAY = 2
# close-spec-gaps-followups:F78: near a lock a monitor change settles for 15 s.
SETTLE_TIMEOUT = Timeout.DEFAULT + 15


def _cons(node, out=None):
    """Every CON of the tree as (layout, number of WINDOW descendants)."""
    out = [] if out is None else out
    if not isinstance(node, dict):
        return out

    def windows(n):
        own = 1 if n.get("nodeType") == "WINDOW" else 0
        return own + sum(windows(c) for c in n.get("children") or [])

    if node.get("nodeType") == "CON":
        out.append((node.get("layout"), windows(node)))
    for c in node.get("children") or []:
        _cons(c, out)
    return out


class TestMultiMonitorTiling:
    def test_window_retiles_across_monitors(self, shell_proxy, two_windows):
        """Moving a window to monitor 2 should re-tile each monitor independently."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        # Both windows start tiled (side by side) on the primary monitor.
        xs = [w.get("rect", {}).get("x", 0) for w in shell_proxy.get_windows()]
        assert xs and all(x < MONITOR_1_X for x in xs), (
            f"both windows should start on monitor 0, got xs={xs}"
        )

        # Move the focused window to the second monitor.
        shell_proxy.ensure_focus()
        assert shell_proxy.move_focused_window_to_monitor(1) == "ok"

        # Poll until BOTH monitors have re-tiled: one window each, each filling its
        # monitor (~full 1920 width minus gaps). The move and the monitor-0 re-tile
        # settle a beat apart, so the width check must be inside the wait predicate.
        def settled_split():
            wins = shell_proxy.get_windows()
            if len(wins) != 2:
                return None
            on0 = [w for w in wins if w.get("rect", {}).get("x", 0) < MONITOR_1_X]
            on1 = [w for w in wins if w.get("rect", {}).get("x", 0) >= MONITOR_1_X]
            if len(on0) != 1 or len(on1) != 1:
                return None
            if on0[0]["rect"]["width"] <= 1700 or on1[0]["rect"]["width"] <= 1700:
                return None
            return (on0[0], on1[0])

        on0, on1 = wait_for(
            settled_split,
            predicate=lambda r: r is not None,
            message="each monitor should hold one window filling it after the move",
        )
        # Proves Forge tiles the two monitors independently rather than sharing one.
        assert on0["rect"]["width"] > 1700 and on1["rect"]["width"] > 1700

    def test_drop_onto_other_monitor_lands_there(self, shell_proxy, two_windows):
        """close-spec-gaps:N14: a window dropped onto a window of the other monitor lands
        on that monitor. The bridge drag leaves the dragged window on its own monitor until
        the drop, the case where the render's clamp used to pull it back."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        shell_proxy.ensure_focus()
        assert shell_proxy.move_focused_window_to_monitor(1) == "ok"

        def xs():
            return sorted(w.get("rect", {}).get("x", 0) for w in shell_proxy.get_windows())

        wait_for(
            xs,
            predicate=lambda v: len(v) == 2 and v[0] < MONITOR_1_X <= v[1],
            message="setup: one window per monitor",
        )

        res = shell_proxy.fuzz_drag("leftmost", "rightmost", "left")
        assert isinstance(res, dict) and res.get("ok") and res.get("dropped"), res

        # The two windows commit their new frames a beat apart, so the width check must be
        # inside the wait predicate.
        wait_for(
            shell_proxy.get_windows,
            predicate=lambda ws: (
                len(ws) == 2
                and all(w.get("rect", {}).get("x", 0) >= MONITOR_1_X for w in ws)
                and all(w.get("rect", {}).get("width", 0) < 1700 for w in ws)
            ),
            message="the dropped window should land on monitor 1, not back on monitor 0",
        )

    def test_drag_keeps_targets_when_window_changes_monitor(self, shell_proxy, two_windows):
        """close-spec-gaps:N15: a window dragged across the monitor edge keeps its drop targets.

        Forge rebuilds sortedWindows, the drag's target list, when the grab begins and on
        every window-entered-monitor. Mutter gives a moving window the monitor that holds
        most of its frame, so a window held behind its middle changes monitor while the
        pointer is still on the old one. The guard before the fix compared the pointer's
        monitor with the window's, so that rebuild left the list empty.

        The bridge holds a MOVING grab on the window of monitor 0, pins the pointer's monitor
        to monitor 0 and moves the real frame three quarters onto monitor 1. Mutter then
        emits window-entered-monitor for real. The list the grab began with already holds
        the other window, so the bridge swaps it for a sentinel: a missing rebuild cannot
        pass for a good one. The grab freezes the render, so the setup first waits for both
        monitors to finish their re-tile."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        shell_proxy.ensure_focus()
        assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
        wait_for(
            shell_proxy.get_windows,
            predicate=lambda ws: (
                len(ws) == 2
                and sum(w["rect"]["x"] >= MONITOR_1_X for w in ws) == 1
                and all(w["rect"]["width"] > 1700 for w in ws)
            ),
            message="setup: one window filling each monitor",
        )

        try:
            begin = shell_proxy.monitor_drag_begin()
            assert begin["ok"], begin
            assert not begin["rebuilt"], begin
            moved = shell_proxy.monitor_drag_move()
            assert moved["ok"], moved
            state = wait_for(
                shell_proxy.monitor_drag_state,
                predicate=lambda s: not s["ok"] or s["srcMonitor"] == s["otherMonitor"],
                message="the dragged window did not change monitor",
            )
            assert state["ok"], state
            assert state["pointerMonitor"] == begin["srcMonitor"], state
            assert state["rebuilt"], f"window-entered-monitor did not rebuild the list: {state}"
            assert state["holdsOther"], f"the drag lost its target on monitor 1: {state}"
        finally:
            shell_proxy.monitor_drag_end()

    def test_keyboard_move_to_other_monitor_keeps_target_sizes(self, shell_proxy, three_windows):
        """close-spec-gaps-followups:F85: a keyboard Move to the other monitor gives one share.

        Tree.move moves the window with extWm.move() before it reparents the node, and
        Mutter emits window-entered-monitor for that move, so the re-home and the move's own
        epilogue both give the window its share. The two windows already on monitor 1 were
        resized unequal; after the move they keep their ratio and the newcomer takes about
        a third of the monitor."""
        from framework.workflow import invoke_resize

        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        def on_monitor_1():
            return sorted(
                (w for w in shell_proxy.get_windows() if w["rect"]["x"] >= MONITOR_1_X),
                key=lambda w: w["rect"]["x"],
            )

        for moved in (1, 2):
            assert shell_proxy.activate_window_on_monitor(0) == "ok"
            assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
            wait_for(
                on_monitor_1,
                predicate=lambda on1, n=moved: len(on1) == n,
                message=f"setup: {moved} window(s) should sit on monitor 1",
            )
        invoke_resize(shell_proxy, "WindowResizeLeft", focus_window="rightmost")
        before = wait_for_stable(on_monitor_1)
        widths = {w["id"]: w["rect"]["width"] for w in before}
        ratio_before = before[0]["rect"]["width"] / before[1]["rect"]["width"]
        assert abs(ratio_before - 1.0) > 0.15, f"setup: resize did not stick: {before}"

        shell_proxy.invoke_forge_action(
            {"name": "Move", "direction": "Right"}, focus_window="leftmost", also_activate=True
        )
        wait_for(
            on_monitor_1,
            predicate=lambda on1: len(on1) == 3,
            message="the moved window did not reach monitor 1",
        )
        after = wait_for_stable(on_monitor_1)
        kept = [w for w in after if w["id"] in widths]
        newcomer = [w for w in after if w["id"] not in widths]
        assert len(kept) == 2 and len(newcomer) == 1, after
        ratio_after = kept[0]["rect"]["width"] / kept[1]["rect"]["width"]
        assert abs(ratio_after - ratio_before) < 0.15, (
            f"the target lost its sizes: before {before}, after {after}"
        )
        assert abs(newcomer[0]["rect"]["width"] - MONITOR_1_X / 3) < MONITOR_1_X * 0.08, (
            f"the moved window should take about a third: {newcomer[0]}"
        )

    def test_tab_dragged_to_other_monitor_untabs_its_group(
        self, shell_proxy, restore_settings, three_windows
    ):
        """close-spec-gaps:N19: a tab dragged onto the other monitor leaves no lone tab group.

        Mutter gives a moving window the monitor that holds most of its frame, and Forge
        re-homes its node on window-entered-monitor, mid-drag. That re-home kept the group
        the tab left TABBED with one window, so the window left behind kept its tab bar. The
        drop could not fix it: it reads the tab's parent, already the other monitor.

        Two windows form a TABBED group on monitor 0 and the third moves to monitor 1. The
        bridge then holds a MOVING grab on a tab and moves its real frame onto monitor 1."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        restore_settings.set("dnd-center-layout", "tabbed")
        time.sleep(Timing.SETTINGS_SETTLE)

        # The group takes the left slot; the third window stays alone on the right.
        res = shell_proxy.fuzz_drag("rightmost", "leftmost", "center")
        assert isinstance(res, dict) and res.get("ok") and res.get("dropped"), res
        wait_for(
            lambda: _cons(shell_proxy.get_forge_tree()),
            predicate=lambda c: ("TABBED", 2) in c,
            message="setup: no TABBED group of two after the center drop",
        )
        # "rightmost" reads live frames, so wait until both tabs sit in the left slot.
        wait_for(
            shell_proxy.get_windows,
            predicate=lambda ws: len(ws) == 3 and sum(w["rect"]["x"] < 100 for w in ws) == 2,
            message="setup: the tabs did not settle in the left slot",
        )
        shell_proxy.invoke_forge_action(
            {"name": "Move", "direction": "Right"}, focus_window="rightmost", also_activate=True
        )
        # The grab freezes the render, so both monitors finish their re-tile first.
        wait_for(
            shell_proxy.get_windows,
            predicate=lambda ws: (
                len(ws) == 3
                and sum(w["rect"]["x"] >= MONITOR_1_X for w in ws) == 1
                and all(w["rect"]["width"] > 1700 for w in ws)
            ),
            message="setup: the lone window did not move to monitor 1",
        )
        assert ("TABBED", 2) in _cons(shell_proxy.get_forge_tree())

        try:
            begin = shell_proxy.monitor_drag_begin()
            assert begin["ok"], begin
            moved = shell_proxy.monitor_drag_move()
            assert moved["ok"], moved
            state = wait_for(
                shell_proxy.monitor_drag_state,
                predicate=lambda s: not s["ok"] or s["srcMonitor"] == s["otherMonitor"],
                message="the dragged tab did not change monitor",
            )
            assert state["ok"], state
            cons = _cons(shell_proxy.get_forge_tree())
            assert not any(lay in ("STACKED", "TABBED") and n == 1 for lay, n in cons), cons
        finally:
            shell_proxy.monitor_drag_end()

        wait_for(
            lambda: shell_proxy.get_stale_decorations(),
            predicate=lambda d: d.get("stale") == 0,
            message="a tab bar of the group the tab left is still visible",
        )


class TestMonitorHotPlug:
    """Monitor hot-plug (workspaces-monitors G3/G4), on a real Mutter.

    Nothing in the extension reacted to a monitor arriving or leaving: the
    `mo{m}ws{n}` scaffold was only ever built by addWorkspace, which returns early
    once the workspace node exists, and there was no removeMonitor at all. So a
    window MOVED to a freshly plugged monitor was never re-homed and snapped back to
    its old monitor on the next render, and an unplugged monitor's nodes and their
    St.Bins stayed live in window_group.

    The fix connects Main.layoutManager::monitors-changed to reloadTree. This drives
    that signal the way Mutter itself does — a DisplayConfig change, which is a
    physical unplug/replug as far as the shell is concerned — and reads the tree and
    window_group back through the bridge. The unit fuzzer models it; this proves it.
    """

    @pytest.fixture(autouse=True)
    def _monitor_settle_done(self, shell_proxy):
        """A replug arms the settle reload (close-spec-gaps-followups:F78): let it land
        here, not in the next test's layout."""
        yield
        wait_for(
            shell_proxy.is_monitor_settle_idle,
            timeout=SETTLE_TIMEOUT,
            message="the monitor settle reload did not finish",
        )

    @staticmethod
    def _on_monitor(win: dict, index: int) -> bool:
        x = win.get("rect", {}).get("x", 0)
        return (x >= MONITOR_1_X) if index == 1 else (x < MONITOR_1_X)

    def test_unplug_rehomes_windows_and_releases_the_scaffold(self, shell_proxy, two_windows):
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        # One window on each monitor, as a real dual-monitor session would hold.
        assert shell_proxy.activate_window_on_monitor(0) == "ok"
        assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
        wait_for(
            lambda: [w for w in shell_proxy.get_windows() if self._on_monitor(w, 1)],
            predicate=lambda on1: len(on1) == 1,
            message="setup: one window should sit on monitor 1",
        )
        assert "mo1ws0" in shell_proxy.get_forge_monitor_nodes()
        actors_before = shell_proxy.get_window_group_child_count()

        try:
            shell_proxy.set_virtual_monitor_count(1)

            wait_for(
                shell_proxy.get_monitor_count,
                predicate=lambda n: n == 1,
                message="Mutter did not report the monitor as gone",
            )
            # The scaffold followed: no node for the vanished monitor remains.
            wait_for(
                shell_proxy.get_forge_monitor_nodes,
                predicate=lambda nodes: nodes and not any(n.startswith("mo1") for n in nodes),
                timeout=SETTLE_TIMEOUT,
                message="tree still holds mo1* nodes after the unplug",
            )
            # Both windows now tile on the surviving monitor, side by side.
            wins = wait_for(
                shell_proxy.get_windows,
                predicate=lambda ws: (
                    len(ws) == 2
                    and all(self._on_monitor(w, 0) for w in ws)
                    and all(w["rect"]["width"] < 1700 for w in ws)
                ),
                message="windows were not re-tiled onto the surviving monitor",
            )
            assert len(wins) == 2
            # forge-h6jc gauge: the unplugged monitor's bins were released, and the
            # rebuild did not stack a second set — the actor count went DOWN by
            # exactly the two bins that monitor owned (one per workspace).
            assert shell_proxy.get_window_group_child_count() < actors_before, (
                "window_group did not shrink after the unplug — the vanished "
                "monitor's scaffold bins are still parented"
            )
        finally:
            shell_proxy.set_virtual_monitor_count(2)
            wait_for(
                shell_proxy.get_monitor_count,
                predicate=lambda n: n == 2,
                message="Mutter did not bring the second monitor back",
            )

    def test_quick_unplug_and_replug_keeps_the_layout(self, shell_proxy, three_windows):
        """close-spec-gaps-followups:F78: a monitor that drops and comes back keeps the layout.

        A DisplayPort MST dock waking from DPMS drops and restores its monitors within a
        few seconds. Forge reloaded the tree on the transient set, which rebuilds every
        window flat (a reload restores stacked and tabbed groups, never a split outside
        them), then reloaded again when the set came back. Now, near a lock, a changed set
        reloads only once it has held for 15 seconds, and the windows Mutter moves
        meanwhile keep their place in the tree.

        Three windows sit on monitor 1, two of them as a VSPLIT column; with the session's
        lock flag set, the second monitor is removed and restored back to back."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        for moved in (1, 2, 3):
            assert shell_proxy.activate_window_on_monitor(0) == "ok"
            assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
            wait_for(
                lambda: [w for w in shell_proxy.get_windows() if self._on_monitor(w, 1)],
                predicate=lambda on1, n=moved: len(on1) == n,
                message=f"setup: {moved} window(s) should sit on monitor 1",
            )
        res = shell_proxy.fuzz_drag("rightmost", "leftmost", "bottom")
        assert isinstance(res, dict) and res.get("ok") and res.get("dropped"), res
        wait_for(
            lambda: _cons(shell_proxy.get_forge_tree()),
            predicate=lambda cons: ("VSPLIT", 2) in cons,
            message="setup: no VSPLIT column of two on monitor 1",
        )
        # No resize may still be in flight when the monitor drops.
        wait_for_stable(shell_proxy.get_windows)

        try:
            shell_proxy.set_session_lock_flag(True)
            shell_proxy.set_virtual_monitor_count(1)
            shell_proxy.set_virtual_monitor_count(2)
            wait_for(
                shell_proxy.get_monitor_count,
                predicate=lambda n: n == 2,
                message="Mutter did not bring the second monitor back",
            )
            # The settle waits for the unlock: read the tree only once it has run.
            shell_proxy.set_session_lock_flag(False)
            wait_for(
                shell_proxy.is_monitor_settle_idle,
                timeout=SETTLE_TIMEOUT,
                message="the monitor settle did not finish after the unlock",
            )
            cons = _cons(shell_proxy.get_forge_tree())
            assert ("VSPLIT", 2) in cons, f"the column was rebuilt flat: {cons}"
            wait_for(
                shell_proxy.get_windows,
                predicate=lambda ws: len(ws) == 3 and all(self._on_monitor(w, 1) for w in ws),
                message="the windows did not come back to monitor 1",
            )
        finally:
            shell_proxy.set_session_lock_flag(False)
            shell_proxy.set_virtual_monitor_count(2)

    def _column_on_monitor_1(self, shell_proxy):
        """Setup for F116: three windows on monitor 1, two of them as a VSPLIT column."""
        for moved in (1, 2, 3):
            assert shell_proxy.activate_window_on_monitor(0) == "ok"
            assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
            wait_for(
                lambda: [w for w in shell_proxy.get_windows() if self._on_monitor(w, 1)],
                predicate=lambda on1, n=moved: len(on1) == n,
                message=f"setup: {moved} window(s) should sit on monitor 1",
            )
        res = shell_proxy.fuzz_drag("rightmost", "leftmost", "bottom")
        assert isinstance(res, dict) and res.get("ok") and res.get("dropped"), res
        wait_for(
            lambda: _cons(shell_proxy.get_forge_tree()),
            predicate=lambda cons: ("VSPLIT", 2) in cons,
            message="setup: no VSPLIT column of two on monitor 1",
        )
        wait_for_stable(shell_proxy.get_windows)

    def _assert_column_kept(self, shell_proxy, message):
        wait_for(
            shell_proxy.is_monitor_settle_idle,
            timeout=SETTLE_TIMEOUT,
            message="the monitor settle did not finish",
        )
        tree = shell_proxy.get_forge_tree()
        cons = _cons(tree)
        trace = shell_proxy.stop_monitor_trace()
        read = tree.get("error") if isinstance(tree, dict) else type(tree).__name__
        assert ("VSPLIT", 2) in cons, f"{message}: {cons}; tree read: {read}; trace: {trace}"

    def test_moved_monitor_keeps_the_layout(self, shell_proxy, three_windows):
        """close-spec-gaps-followups:F116: a monitor that only moves keeps the layout.

        Live, a laptop panel came back under the same 4K screen at another x offset after
        a dock flap, and the tree reloaded, which rebuilds splits flat. Same count, same
        primary, same size at each index is the same set: the tree stays and the render
        re-places the windows."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")
        self._column_on_monitor_1(shell_proxy)
        try:
            assert shell_proxy.start_monitor_trace() == "ok"
            shell_proxy.set_virtual_monitor_count(2, [(0, 0), (MONITOR_1_X, 120)])
            self._assert_column_kept(shell_proxy, "a moved monitor rebuilt the column flat")
            # Mutter may send some of them to the primary first (their preferred monitor).
            wait_for(
                shell_proxy.get_windows,
                predicate=lambda ws: len(ws) == 3 and all(self._on_monitor(w, 1) for w in ws),
                message="the windows did not come back to the moved monitor",
            )
        finally:
            shell_proxy.stop_monitor_trace()
            shell_proxy.set_virtual_monitor_count(2)

    def test_renumbered_monitors_keep_the_layout(self, shell_proxy, three_windows):
        """close-spec-gaps-followups:F116: the same monitors renumbered keep the layout.

        Live, a dock restored the same two screens in the other index order, the primary
        on index 1, and the tree reloaded. The same layout applied with the logical
        monitors in the other order is meant to renumber them; the test checks Mutter did,
        then that the column survived on its screen."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")
        self._column_on_monitor_1(shell_proxy)
        primary_before = shell_proxy.get_primary_monitor()
        try:
            assert shell_proxy.start_monitor_trace() == "ok"
            shell_proxy.set_virtual_monitor_count(2, order=[1, 0])
            wait_for(
                shell_proxy.get_primary_monitor,
                predicate=lambda p: p != primary_before,
                message="precondition: Mutter kept the monitor numbering for a reordered config",
            )
            self._assert_column_kept(shell_proxy, "renumbered monitors rebuilt the column flat")
            wait_for(
                shell_proxy.get_windows,
                predicate=lambda ws: len(ws) == 3 and all(self._on_monitor(w, 1) for w in ws),
                message="the windows left the screen at x 1920",
            )
        finally:
            shell_proxy.stop_monitor_trace()
            shell_proxy.set_virtual_monitor_count(2)

    def test_replug_adds_the_scaffold_so_a_moved_window_stays(self, shell_proxy, two_windows):
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        actors_at_two = shell_proxy.get_window_group_child_count()
        try:
            # Start from one monitor, then plug the second in.
            shell_proxy.set_virtual_monitor_count(1)
            wait_for(shell_proxy.get_monitor_count, predicate=lambda n: n == 1)
            wait_for(
                shell_proxy.get_forge_monitor_nodes,
                predicate=lambda nodes: nodes and not any(n.startswith("mo1") for n in nodes),
                timeout=SETTLE_TIMEOUT,
            )

            shell_proxy.set_virtual_monitor_count(2)
            wait_for(shell_proxy.get_monitor_count, predicate=lambda n: n == 2)
            # The G4 half: nodes for the NEW monitor exist for every workspace without
            # any window having been created on it.
            wait_for(
                shell_proxy.get_forge_monitor_nodes,
                predicate=lambda nodes: "mo1ws0" in nodes,
                timeout=SETTLE_TIMEOUT,
                message="no mo1ws0 node after the replug — hot-plug did not add the monitor",
            )

            # And a window moved there STAYS there — before the fix it snapped back
            # to monitor 0 on the next render because updateMetaWorkspaceMonitor
            # could not find a node to re-home it under.
            assert shell_proxy.activate_window_on_monitor(0) == "ok"
            assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
            on1 = wait_for(
                lambda: [w for w in shell_proxy.get_windows() if self._on_monitor(w, 1)],
                predicate=lambda ws: len(ws) == 1 and ws[0]["rect"]["width"] > 1700,
                message="window moved to the replugged monitor did not stay and fill it",
            )
            assert len(on1) == 1
            # Two full cycles later the actor count is back where it started: the
            # rebuild released exactly what it recreated (forge-h6jc).
            assert shell_proxy.get_window_group_child_count() == actors_at_two
        finally:
            shell_proxy.set_virtual_monitor_count(2)

    # Every normal window: its stable id, monitor and workspace as Mutter has them.
    WINDOWS_JS = r"""(() => JSON.stringify(global.get_window_actors()
      .map((a) => a.meta_window)
      .filter((w) => w && w.get_window_type() === imports.gi.Meta.WindowType.NORMAL)
      .map((w) => ({ id: w.get_stable_sequence(), monitor: w.get_monitor(),
                     ws: w.get_workspace() ? w.get_workspace().index() : -1 }))))()"""

    def _focus(self, shell_proxy, wid):
        return shell_proxy.eval(
            "(() => { const w = global.get_window_actors().map((a) => a.meta_window)"
            f".find((m) => m && m.get_stable_sequence() === {wid});"
            " w.activate(global.get_current_time());"
            " return global.display.focus_window === w ? 'focused' : 'not focused'; })()"
        )

    def _window(self, shell_proxy, wid):
        return next((w for w in shell_proxy.eval(self.WINDOWS_JS) if w["id"] == wid), None)

    # The reporter's desk: the external (secondary) monitor at the origin, the laptop
    # (primary) below it, so unplugging the external slides the laptop up to (0, 0).
    LIVE_LAYOUT = [(0, 1080), (0, 0)]
    PRIMARY_JS = "(() => JSON.stringify(global.display.get_primary_monitor()))()"
    SCREENS_JS = r"""(() => JSON.stringify([...Array(global.display.get_n_monitors()).keys()]
      .map((i) => { const r = global.display.get_monitor_geometry(i);
                    return [i, r.x, r.y, r.width, r.height]; })))()"""

    def test_replug_leaves_a_primary_window_on_its_workspace(
        self, shell_proxy, two_windows, restore_settings
    ):
        """Live report 2026-10-07: after a replug, a window on workspace 2 of the laptop
        screen jumped to the external screen, next to the focused browser."""
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")
        restore_settings.set("new-window-placement", "focus")

        try:
            shell_proxy.set_virtual_monitor_count(2, self.LIVE_LAYOUT)
            wait_for(
                shell_proxy.is_monitor_settle_idle,
                timeout=SETTLE_TIMEOUT,
                message="setup: the monitor settle did not finish",
            )
            wait_for(
                shell_proxy.get_forge_monitor_nodes,
                predicate=lambda nodes: {"mo0ws0", "mo1ws0"} <= set(nodes),
                message="setup: Forge did not rebuild both monitors after the layout change",
            )
            time.sleep(Timing.LAYOUT_CHANGE)
            primary = int(shell_proxy.eval(self.PRIMARY_JS))
            secondary = 1 - primary

            # A (the browser) on the secondary monitor, B (Slack) on workspace 2 of the
            # primary. The layout change may have left both windows anywhere.
            a, b = (
                w["id"]
                for w in wait_for(
                    lambda: shell_proxy.eval(self.WINDOWS_JS),
                    predicate=lambda ws: len(ws) == 2,
                    message="setup: two windows",
                )
            )
            moves = []
            for wid, monitor in ((a, secondary), (b, primary)):
                moves.append(self._focus(shell_proxy, wid))
                moves.append(shell_proxy.move_focused_window_to_monitor(monitor))
            screens = shell_proxy.eval(self.SCREENS_JS)
            wait_for(
                lambda: (self._window(shell_proxy, a), self._window(shell_proxy, b)),
                predicate=lambda p: p[0]["monitor"] == secondary and p[1]["monitor"] == primary,
                message=f"setup: A on the secondary monitor, B on the primary ({primary}); "
                f"moves {moves}, screens {screens}",
            )
            shell_proxy.eval(
                "(() => { const w = global.get_window_actors().map((a) => a.meta_window)"
                f".find((m) => m && m.get_stable_sequence() === {b});"
                " w.change_workspace_by_index(1, false); return 'ok'; })()"
            )
            wait_for(
                lambda: self._window(shell_proxy, b),
                predicate=lambda w: w is not None and w["ws"] == 1 and w["monitor"] == primary,
                message="setup: B on workspace 2 of the primary monitor",
            )
            # The focus stays on the secondary monitor, as in the live session.
            self._focus(shell_proxy, a)

            shell_proxy.set_virtual_monitor_count(1)
            wait_for(shell_proxy.get_monitor_count, predicate=lambda n: n == 1)
            # The cable stays out for a moment, as in the live report.
            time.sleep(REPLUG_DELAY)
            shell_proxy.set_virtual_monitor_count(2, self.LIVE_LAYOUT)
            wait_for(shell_proxy.get_monitor_count, predicate=lambda n: n == 2)
            primary = int(shell_proxy.eval(self.PRIMARY_JS))

            # B must not move for the whole settle of the replug (the live run
            # rebuilt the tree twice, about 6 s apart).
            moved = None
            try:
                moved = wait_for(
                    lambda: self._window(shell_proxy, b),
                    predicate=lambda w: w is None or w["monitor"] != primary or w["ws"] != 1,
                    timeout=8,
                )
            except WaitTimeoutError:
                pass
            assert moved is None, f"B left workspace 2 of the primary monitor: {moved}"
        finally:
            shell_proxy.set_virtual_monitor_count(2)


class TestMonocleScope:
    """workspaces-monitors G5: monocle acts on the FOCUSED window's monitor.

    It used to take monitorNodes[0] whatever the user was looking at, so invoking it
    from the second screen appeared to do nothing while quietly re-tabbing the first.
    i3/sway scope fullscreen per output; Forge now follows the focus — not the
    pointer, which is a keyboard action's poorest proxy for attention: with
    move-pointer-focus off it can be resting on another screen entirely. The pointer
    is parked on monitor 0 here on purpose, so a pointer-scoped implementation would
    fail this.
    """

    def test_monocle_collapses_the_focused_monitor_only(self, shell_proxy, four_windows):
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        # Two windows per monitor. Focus one that is still ON monitor 0 before each
        # move — ensure_focus() would happily re-pick the window just moved.
        for expected_on_1 in (1, 2):
            assert shell_proxy.activate_window_on_monitor(0) == "ok"
            assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
            wait_for(
                lambda: [w for w in shell_proxy.get_windows() if w["rect"]["x"] >= MONITOR_1_X],
                predicate=lambda on1, n=expected_on_1: len(on1) == n,
                message=f"setup: expected {expected_on_1} window(s) on monitor 1",
            )

        # Baseline only once BOTH monitors have settled into two half-width windows:
        # monitor 0 is still re-tiling from three windows to two right after the
        # moves, and a baseline taken mid-re-tile makes the monocle look like it
        # touched a monitor it never did. (Seen: a 630-wide third-of-screen leftover
        # in the baseline, "changed" to 948 by the re-tile the monocle's own render
        # happened to flush.)
        def two_halves_each():
            ws = shell_proxy.get_windows()
            if len(ws) != 4:
                return None
            per = {0: [], 1: []}
            for w in ws:
                per[1 if w["rect"]["x"] >= MONITOR_1_X else 0].append(w["rect"]["width"])
            if any(len(v) != 2 for v in per.values()):
                return None
            if any(not (850 < width < 1000) for v in per.values() for width in v):
                return None
            return ws

        split = wait_for(
            two_halves_each,
            predicate=lambda r: r is not None,
            message="setup: expected two half-width windows on each monitor",
        )
        mon0_before = sorted(
            (w["rect"]["x"], w["rect"]["width"]) for w in split if w["rect"]["x"] < MONITOR_1_X
        )

        # Focus is on monitor 1 (the last moved window). Park the POINTER on 0.
        shell_proxy.simulate_mouse_move(200, 200)
        shell_proxy.invoke_forge_action({"name": "WorkspaceMonocleToggle"})

        def collapsed_on_1():
            ws = shell_proxy.get_windows()
            on1 = [w for w in ws if w["rect"]["x"] >= MONITOR_1_X]
            on0 = sorted(
                (w["rect"]["x"], w["rect"]["width"]) for w in ws if w["rect"]["x"] < MONITOR_1_X
            )
            if len(on1) != 2 or len(on0) != 2:
                return None
            # Monocle = one tabbed container: both windows share (~) one rect that
            # spans the monitor. Side by side they would each be ~half as wide.
            rects = [(w["rect"]["x"], w["rect"]["width"]) for w in on1]
            same_rect = abs(rects[0][0] - rects[1][0]) < 30 and abs(rects[0][1] - rects[1][1]) < 30
            wide = all(w > 1700 for _, w in rects)
            return (same_rect and wide, on0)

        collapsed, mon0_after = wait_for(
            collapsed_on_1,
            predicate=lambda r: r is not None and r[0],
            message="monitor 1 did not collapse into a monocle",
        )
        assert collapsed
        # ...and monitor 0 was left completely alone — still two side-by-side windows.
        assert mon0_after == mon0_before, (
            f"monocle touched monitor 0: {mon0_before} -> {mon0_after}"
        )

        # Toggle off restores monitor 1 to a split; monitor 0 still untouched.
        shell_proxy.invoke_forge_action({"name": "WorkspaceMonocleToggle"})
        wait_for(
            lambda: [w for w in shell_proxy.get_windows() if w["rect"]["x"] >= MONITOR_1_X],
            predicate=lambda on1: len(on1) == 2 and all(w["rect"]["width"] < 1700 for w in on1),
            message="monitor 1 did not return to a split after toggling monocle off",
        )


class TestWorkspaceSwitchKeepsSecondary:
    """workspaces-monitors US7: a workspace switch on the primary never touches the secondary.

    Fires the home sweep the way DING does (a `workspace-changed` on a primary window)
    and pins the secondary's home subtree and geometry across a ws0 -> ws1 -> ws0 trip.
    """

    @staticmethod
    def _secondary_home(shell_proxy) -> dict:
        # ROOT > ws0 > [mo0ws0, mo1ws0]: the secondary's one and only home.
        return shell_proxy.get_tree_structure()["children"][0]["children"][1]

    @staticmethod
    def _secondary_rects(shell_proxy) -> list:
        return sorted(
            (w["rect"]["x"], w["rect"]["width"])
            for w in shell_proxy.get_windows()
            if w["rect"]["x"] >= MONITOR_1_X
        )

    def test_workspace_switch_keeps_secondary_layout(self, shell_proxy, four_windows):
        if shell_proxy.get_monitor_count() < 2:
            pytest.skip("requires 2 virtual monitors (FORGE_E2E_VIRTUAL_MONITORS=2)")

        for expected_on_1 in (1, 2):
            assert shell_proxy.activate_window_on_monitor(0) == "ok"
            assert shell_proxy.move_focused_window_to_monitor(1) == "ok"
            wait_for(
                lambda: [w for w in shell_proxy.get_windows() if w["rect"]["x"] >= MONITOR_1_X],
                predicate=lambda on1, n=expected_on_1: len(on1) == n,
                message=f"setup: expected {expected_on_1} window(s) on monitor 1",
            )
        wait_for(
            lambda: self._secondary_rects(shell_proxy),
            predicate=lambda r: len(r) == 2 and all(850 < width < 1000 for _, width in r),
            message="setup: expected two half-width windows on monitor 1",
        )
        home_before = self._secondary_home(shell_proxy)
        rects_before = self._secondary_rects(shell_proxy)
        assert home_before["childCount"] == 2, home_before

        # Round 1: ws1 becomes active and one of the two primary windows follows it
        # there; round 2: back to ws0, and it is brought back (1 stayed + 1 returned).
        for ws_index, primary_count in ((1, 1), (0, 2)):
            shell_proxy.activate_workspace(ws_index)
            wait_for(
                shell_proxy.get_active_workspace_index,
                predicate=lambda i, want=ws_index: i == want,
                message=f"workspace {ws_index} did not become active",
            )
            # What DING does on every switch: re-parent a window onto the active
            # workspace, which emits workspace-changed and triggers Forge's home sweep.
            moved = shell_proxy.eval(
                "(() => { const Meta = imports.gi.Meta;"
                " const w = global.get_window_actors().map((a) => a.meta_window)"
                "   .find((m) => m && m.get_monitor() === 0"
                "     && m.get_window_type() === Meta.WindowType.NORMAL"
                "     && !m.is_on_all_workspaces()"
                f"     && m.get_workspace().index() !== {ws_index});"
                " if (!w) return JSON.stringify({ error: 'no primary window to move' });"
                f" w.change_workspace_by_index({ws_index}, false);"
                " return JSON.stringify({ ok: true }); })()"
            )
            assert moved == {"ok": True}, moved
            wait_for(
                lambda: shell_proxy.get_tree_structure()["children"][ws_index]["children"][0],
                predicate=lambda mo0, n=primary_count: mo0["childCount"] == n,
                message=f"the moved primary window should be tracked under ws{ws_index}",
            )

            assert self._secondary_home(shell_proxy) == home_before, (
                f"secondary home changed after switching to ws{ws_index}"
            )
            assert self._secondary_rects(shell_proxy) == rects_before, (
                f"secondary geometry changed after switching to ws{ws_index}"
            )
