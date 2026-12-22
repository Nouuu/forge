# Rendering & placement pipeline

How a tree mutation becomes on-screen geometry. Entry point: `renderTree()` in
`window.js`. See [architecture.md](architecture.md) for the surrounding subsystems.

## `renderTree(from, force)` — `window.js`

Renders are **debounced** through a single `GLib.idle_add` source so the bursts of
GNOME signals that follow one user action collapse into one layout pass.

- If render is frozen (mid-grab) or `tiling-mode-enabled` is off, it only refreshes
  decorations/borders and returns.
- Otherwise it schedules the idle body **once** (guarded by `_renderTreeSrcId`).

During a window-system resize grab (pointer, touch, GNOME's Alt+F8), the grabbed tiled
window's own `size-changed` renders, so its neighbours follow the edge live (F-08). Forge's
own keyboard resize is excluded through `_manualResizeEndWindow`, which `resize()` sets
before its `move()` because X11 emits `size-changed` inside the request. A floating
grabbed window never renders. Alt+F8 begins with no edge: `_pickKeyboardResizeEdge` picks
the one the frame shows moved, as Mutter does in place on the first arrow key.

The idle body (`window.js`) runs this exact order — **the order is
load-bearing**:

```
tree.pruneDeadWindows()              // drop nodes whose Meta.Window wrapper is finalized —
                                     // one dead wrapper would throw out of every later step (forge-4b6)
processFloats()                      // classify every window TILE vs FLOAT
_reconcileFullscreenFloatDemotion()  // after processFloats, which re-pins floats (forge-zo4)
tree.render(from)                    // compute rects + move tiled windows
handleMaximizeOnSingle()             // maximize a lone tiled window per monitor
updateDecorationLayout()             // tab/stack decorations
updateBorderLayout()                 // focus/split borders
```

The source ID is reset in a `finally` (`window.js`): if a throw left it set,
every future `renderTree()` would no-op and new windows would stay floating
(Bug #531 / forge-cuv).

## `processFloats()` — `window.js`

Runs **every render**, unconditionally re-deciding tile-vs-float for each window:

```
nodeWindow.float = isFloatingExempt(w) || !workspaceTiled(w) || !monitorTiled(w)
```

There is **no persisted-float guard**. Consequence: any `Meta.Window` property
change that should affect tiling (e.g. `notify::wm-class`, `notify::above`) must be
wired to a per-window signal in `trackWindow` that calls `renderTree()`, or the
float decision is never re-evaluated.

## `tree.render → processNode → apply` — `tree.js`

- **`Tree.render(from)`** (`tree.js`) walks the tree.
- **`processNode`** (`tree.js`) sets each node's `renderRect` from its share of
  the parent, applying gaps/margins. Sibling sizes are percentage-based
  (`computeSizes` / `resetSiblingPercent` in `tree.js`).
- **`apply`** (`tree.js`) moves **every `mode === TILE` window** to its computed
  `renderRect` via `extWm.move()`.

### `move()` — the universal placement chokepoint (`window.js`)

Every tiled window is positioned here. It early-returns on a missing window and on
one under a live Forge grab (`grabMode` / `_draggedNodeWindow`, unless the caller
passes `commitDuringGrab`), and otherwise always calls `Compat.unmaximize()` before
`move_resize_frame`. It has **no fullscreen check** — the fullscreen exclusion lives
in `Tree.apply`'s tiled-children filter, which is where fullscreen-dependent
placement logic belongs.

On Wayland a resize lands only when the client draws, with its position. Two rules
follow:

- The placement is **one** `move_resize_frame` (Nouuu/forge#10). Mutter applies a pure
  move at once with the size the client last committed, so a separate `move_frame`
  showed the new position with the old size, which could sit on another monitor and
  re-home the window there.
- Besides a window already at its target (Bug #351), it skips one whose last request
  had the same target and whose client has drawn nothing since (`_forgeRequest`,
  Nouuu/forge#12). Re-sending it would replace a move Mutter queued meanwhile, such as
  `move_to_monitor`.

### Fullscreen / maximize gotchas

A fullscreen window keeps `mode === TILE` (fullscreen doesn't change node mode), so:

- `apply()` must **filter `is_fullscreen`** out of its tiled children, or it
  re-slices the fullscreen window to a split rect.
- `apply()` also skips a tile that keeps its maximize (`_keepsMaximize`): the lone
  tiled window, any axis (forge-dyt2), or, while `auto-unmaximize-for-tiling` is off, a
  tile maximized on both axes (close-spec-gaps:N11). `move()` is the render's only
  unmaximizer.
- `_shouldRejectExternalMaximize` (Bug #461, on `size-changed`/`position-changed`)
  unmaximizes every maximized tile `_keepsMaximize` does not keep, so the signal path
  and the render share one definition of a kept maximize: a kept window survives its
  next size change, and a one-axis edge snap beside tiled windows is rejected whatever
  the setting.
- A swap (`swapPairs`, through `move()`) unmaximizes the windows it moves, a kept one
  included. So does a keyboard move (`tree.move`): through `move()` across monitors, and
  through `_finishMove` on a reparent while the setting is off. On, `_finishMove` leaves
  it to the render, which keeps a lone tile's maximize as before.
- A keyboard resize (`resize()`) of a kept maximize unmaximizes and re-renders instead
  of resizing: the maximized frame as `initRect` would skew the split, as in forge-v4wh.
- `handleMaximizeOnSingle()` (`window.js`) maximizes the sole tiled window per
  monitor — but must **skip a lone fullscreen window** (it reads as not-maximized).
- `updateDecorationLayout()` (`window.js`) hides decorations on monitors with a
  maximized/fullscreen window, and its filter must also exclude **minimized**
  windows.

Headless E2E can't discriminate these geometry bugs (Mutter clamps fullscreen/
maximize itself) — prove them with unit tests at the `move()`/`apply()` level.

## Tree reload vs. render

`tree.reload()` (`tree.js`) is the **only full tree wipe**: it clears children and
recreates the `WORKSPACE`/`MONITOR` scaffold at the live workspace and monitor
counts, after which `reloadTree` re-tracks windows **flat**. `STACKED`/`TABBED`
groupings survive it — `reloadTree` brackets the wipe with
`snapshotLayoutGroups()` / `restoreLayoutGroups()` (forge-bqa, nested sub-splits
included via forge-4y80). Four callers reach it (`reloadTree`, `window.js`):
`enable()`, `workspaces-reordered`, `monitors-changed`, and the
no-`mo{m}ws{n}`-node fallback inside `trackWindow`.

Everything else **preserves** the tree by routing to `renderTree` (which never
clears containers): workareas-changed, workspace add/remove and active-workspace
all re-track or re-render without wiping.

**Monitor hot-plug is the one case that must wipe.** The `mo{m}ws{n}` scaffold is
only ever built by `addWorkspace` -> `tree.addMonitor`, and `addWorkspace` returns
early once the `ws{n}` node exists — so nothing rebuilds it in place, and there is
no `removeMonitor`. `_onMonitorsChanged` therefore reloads, which recreates the
nodes at the new count and tears down the stale `St.Bin`s in one step. The signal
is `Main.layoutManager::monitors-changed` — **MetaDisplay does not emit it**
(forge-0rb6), and the handler ignores a zero-monitor report so a KVM switch or lock
does not wipe the tree. A changed set does not reload at once
(close-spec-gaps-followups:F78). `_armMonitorSettle` waits with the session unlocked: `MONITOR_SETTLE_MS` (15 s: the dock in the
report dropped its link about every 11 s) while locked, and for `UNLOCK_GRACE_MS` (30 s) after
the unlock the extension reports through `noteUnlock` when the set already changed since the lock
(`noteLock`, F147); `MONITOR_SETTLE_SHORT_MS` (5 s, F139: a dock in use listed its screens again
in steps 3 s apart) otherwise. A settle that began with 15 s keeps them when it is re-armed.
`_onMonitorsSettled` then renders if the set
came back to the tree's (`_monitorKey`) or reloads once. Meanwhile (`_monitorsInFlux`) a
`window-entered-monitor` and the idle workspace reconcile leave the windows Mutter
moved where they are in the tree; the reload itself still re-homes every window. A set
that comes back keeps the settle armed (Mutter flips workspaces before the shell
signals) and then only renders, which puts each tiled window back where the tree has
it; a float, a lone maximized window or a fullscreen window Mutter left elsewhere
keeps its old node until a later reconcile. A DisplayPort MST dock waking from DPMS
drops and restores its monitors several times in a few seconds; reloading on each
state rebuilt the layout flat. A window the user moves to a monitor just plugged in stays
there: no render runs meanwhile (F118) and the reload re-tracks it where it is.

The same screens can come back in another form (close-spec-gaps-followups:F116), and
`_syncSameScreens`, first in `_onMonitorsChanged`, then keeps the tree. "Moved" means the
same count, primary index and size at each index: it stores the live key and the render
re-places the windows from the live work areas. "Renumbered" means the same distinct
rects with the primary's rect unchanged: it renames each `mo{m}ws{n}` through the map,
renumbers `monitor-skip-tile` (`_renumberSkipList` with that key) and stores the live key.
Both need every tracked tiled window to report the mapped index already. Mutter sends each
window to its preferred monitor first, then to the one it was on
(`meta_window_find_monitor_from_id`), so a window opened on one screen and moved to another
can leave on any change; the windows then disagree with the map and the settle decides.
The check can only run here: Mutter updates the windows one by one inside
`monitors-changed-internal` and emits each `window-entered-monitor` there, before the
public `monitors-changed` the shell re-emits synchronously, so a window not reached yet
still reports its old index. Until then `updateMetaWorkspaceMonitor` holds a
`window-entered-monitor` re-home, and `_reconcileWindowHomes` waits, while the live key
differs from `_monitorKey` (`_monitorSetDiffers`). `reloadTree` logs `reload tree from
<reason>` and the end of a settle logs both keys, so a reload is visible in the journal.

The end of a settle tries it too (close-spec-gaps-followups:F140): `_onMonitorsSettled` calls
`_syncSameScreens(true)`, which skips the window check. Mutter may have moved the windows from
screen to screen by then, so their live monitor proves nothing, and the rects prove as much as
the identical key does. Two equal screens that trade numbers fit both "moved" (same size at
each index) and "renumbered" (F141): at the signal the map the windows agree with wins, once
settled the rects do, so "renumbered" comes first. The cost: two equal screens that traded
both number and place keep the layout by number. A `window-added` is held like a `window-entered-monitor` when
the window changed monitor (`_isMonitorMove`): with workspaces only on the primary, a window
Mutter sends there joins a workspace. One that stays on its monitor went to another workspace
and is followed at once.

A workspace added or removed during a settle does not re-track the windows either
(close-spec-gaps-followups:F142): `_onWorkareasChanged` only renders and leaves
`workspaceAdded` and `workspaceRemoved` for the next `workareas-changed`. With dynamic
workspaces, a screen that drops sends its windows to the primary and can add one.

While a settle or its reload is pending and the live key differs from `_monitorKey`, the tree is
stale (`_isMonitorTreeStale`): its indices belong to the previous set, and drawing it whole piled
every window on whichever screen took index 0 (close-spec-gaps-followups:F118). The render then
places only what it can recognise (F146). `liveMonitorIndex` gives the live index of a tree
monitor whose size is unique in both sets, and null for any other: `processNode` skips those,
`visibleMonitorNodes` leaves them out so their bars are hidden, and `apply` moves only a window
that already is on its monitor's screen (`isOnLiveMonitor`). Holding everything left the tab bars
of the screen that stayed at its old position, off screen. The end of the settle always renders
or reloads, so a window opened meanwhile is placed then.

Only `_onMonitorsChanged` arms or re-arms the settle (close-spec-gaps-followups:F117). A held
`window-entered-monitor` re-home and a held reconcile wait without touching it: when they
re-armed it, every drag of the user restarted the 15 s, the settle ran as long as the user
kept moving windows, and each move snapped back on the next render.

## Floating subsystem

Float is the node's `mode` (`FLOAT`), set by `processFloats` each render — a float
keeps its tree node, it is not detached.

- **`isFloatingExempt`** precedence is a three-step ladder, not two:
  1. An explicit per-window (`wmId`) or per-title (`wmTitle`) **tile** override wins
     outright.
  2. Otherwise a per-window/per-title **float** override wins (forge-11k) — this is
     what lets a "Picture-in-Picture" float rule beat the bundled class-only tile
     rules for Chrome/Brave/Chromium.
  3. Only then does a **bare class-only** tile override apply, and it does *not* drag
     float-by-role windows (dialogs, modals, transients, overlays) into the grid
     (forge-jbkg).

  Toggled via `toggleFloatingMode`
  (`window.js`); `Super+c` = per-window, `Super+Shift+c` = class-wide. A
  per-window remove must never delete a class-wide override.
- A **non-resizable** window (`allows_resize()` false) floats by type (Bug #294). Mutter
  also reports a window maximized on both axes or fullscreen as non-resizable, so those
  are not counted, or each maximized tile would float at the next render
  (close-spec-gaps:N12). A one-axis edge snap stays resizable.
- **Always-on-top** is re-pinned (`make_above`) by `processFloats` on every render,
  so any code changing a float's above-state must run *after* `processFloats` in the
  same idle. To put a float beneath a fullscreen window you need `unmake_above()`
  **and** `lower()` (unpin alone doesn't restack); restore re-raises with
  `make_above()`. Guard Forge's own toggles with a suppress flag so `notify::above`
  isn't read as a user pin.

## CSS / theme engine

`ThemeManagerBase` (`lib/shared/theme.js`) parses the stylesheet with the bundled
CSS parser in `lib/css/` and exposes `getCssProperty`/`setCssProperty`.
`updateDecorationLayout()` / `updateBorderLayout()` apply style classes
(`.window-tiled-border`, `.window-tabbed-tab`, palette classes …) to the actors.
Users override appearance at
`~/.config/forge/stylesheet/forge/stylesheet.css`; `patchCss()` syncs bundled
defaults into the user profile, and a GSettings trigger reloads the stylesheet.

Every build, debug included, reads and writes that profile copy. The installed
`stylesheet.css` is only read, as a fallback, and never written. `patchCss()` runs when
`cssTag` (`theme.js`) is above the stored `css-last-update`, and keeps the copy it
replaces as `stylesheet.css.<tag>.bak`, one per tag.

**Dev builds:** after `make dev`, an edit to the source `stylesheet.css` does not show,
because the shell loads the profile copy. Delete that copy (it is re-seeded from the
installed file) or bump `cssTag`, then restart the shell.

`_updateCss()` refuses to write when the profile copy could not be read or its parse
reported errors, so the user's file is never replaced by the fallback. No cheatsheet
actor with a `.forge-cheatsheet*` class sets an inline `style`, so its class rule in
`stylesheet.css` styles it. That includes the close button: its `color`, `border-radius`
and `padding` are in the `.forge-cheatsheet-close` rule. Only actors with no class keep an
inline style.
