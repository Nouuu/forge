# Layouts: how tiling works

Forge arranges each workspace's windows in a **tree** of containers, like i3/sway.
Every container arranges its children in one of a few **layouts**; you reshape the
tree with keyboard shortcuts (or drag-and-drop). Default chords are shown below —
press **`Super+Shift+/`** any time to open the in-app cheatsheet with your current
bindings, and see [keybindings.md](keybindings.md) to customize them.

## Splits (the default)

New windows tile side-by-side. A container is either a **horizontal split**
(windows left-to-right) or a **vertical split** (stacked top-to-bottom).

- **Toggle a container's split direction** — `Super+g`.
- Splits **nest**: split one pane vertically while its parent stays horizontal, and
  you get an L-shaped layout. This is how complex layouts are built.
- New windows inherit the focused container's split. Enable **Auto Split /
  Quarter Tiling** (`auto-split-enabled`, off by default) to alternate the split
  direction automatically based on the focused pane's shape.

## Stacked and tabbed

Instead of splitting space, a container can show one child at a time:

- **Stacked** (`Super+Shift+s`) — children listed vertically; the focused one
  expands (like a stack of title bars).
- **Tabbed** (`Super+Shift+t`) — children shown as a tab strip; toggle the tab
  decoration with the tab-decoration shortcut.
- Both modes are **on by default** (`stacked-tiling-mode-enabled` /
  `tabbed-tiling-mode-enabled`, in Preferences → Tiling → Behavior). Turn a mode off
  and its toggle shortcut does nothing.
- `auto-exit-tabbed` (on by default) drops a container back to a split when only one
  tab remains.
- `default-window-layout` (`tiled` | `tabbed` | `stacked`) sets the layout a newly
  *split* container starts in, and with `tabbed`/`stacked` a new window joins the
  focused window as a tab of that container instead of splitting next to it.

### Tab bar appearance

In Preferences → Appearance:

- **Tab bar position** (`tab-position`, default `top`) — put the stacked/tabbed
  title bars at the `top` or `bottom` of their container.
- **Tab bar height** (`stacked-tab-bar-height`, default `35`, range 1–200) — height
  in pixels of each title bar.

Turning tab decorations off entirely (the tab-decoration shortcut,
`showtab-decoration-enabled`) hides the bars; stacked children then overlap fully
and you switch between them with focus navigation.

## Re-orient a split when a window closes

**Auto re-orient on close** (`auto-reorient-on-close`, **off** by default, in
Preferences → Tiling) flips a split container's direction to match its shape when
one of its children closes — so a container left tall and narrow becomes a vertical
split, and a wide short one becomes horizontal.

It's off by default because it overrides a split direction you set by hand with
`Super+g` / split-vertical / split-horizontal.

## Monocle

Monocle gathers the tiled windows of the **monitor you are on** into a single
**tabbed** container — you see one window at a time and switch with the tab strip, a
focus mode for a busy screen. Like i3/sway, the scope is one output: on a
multi-monitor workspace your other screens keep their layout. Toggle again to return to your previous split layout. Bind it
yourself: **`workspace-monocle-toggle` has no default chord** (set one in
Preferences → Keyboard).

## Snap / quarter presets

Snap the focused window to a region without restructuring the tree (defaults use
`Ctrl+Alt`):

- Halves/thirds: snap 1/3 and 2/3 left/right (e.g. `Ctrl+Alt+d` = 1/3 left).
- **Center** — `Ctrl+Alt+c`.

## Golden ratio

**Golden ratio resize** splits the focused window against its siblings at ≈1.618
instead of evenly — a wide editor beside a narrower companion pane. It reshapes the
existing container rather than restructuring the tree, and `Super+equal` (reset
sizes) puts everything back to an even split.

**`window-golden-ratio` has no default chord** — assign one in Preferences →
Keyboard.

## Maximized windows

**Unmaximize windows when tiling** (`auto-unmaximize-for-tiling`, on by default, on the
Tiling page of Preferences) unmaximizes the maximized tiled windows of a monitor when a
new window tiles there, so the new window gets its share. Turn it off and a window you
fully maximized stays maximized, also when its size changes later. Even off, a window
snapped to a screen edge (maximized on one axis only) is still re-tiled beside other
tiled windows, and the swap, move, resize (`window-resize-*`), expand (`window-expand`) and
shrink (`window-shrink`) shortcuts still unmaximize the windows they move or resize.

## Float vs tile

Any window can be pulled out of the tree to **float**, or floated for its whole app
class, via the [float toggles](keybindings.md#common-defaults). Some apps float
automatically; you control this per-app with [window rules](rules.md). A floating
window keeps its place in the tree and re-tiles when you toggle it back.

## Drag to tile

Drag a window over another and drop it to tile it there (left / right / top / bottom
/ center). Forge can draw a **preview hint** of where it will land, but that hint is
off by default — turn on `preview-hint-enabled` to see it.

What a **center** drop does is set by `dnd-center-layout`: `tabbed` (the default) or
`stacked` wraps the two windows in a container of that layout, and `swap` exchanges
the two windows in place instead. Whether you must hold a modifier while dragging is
set by the drag mask — see [keybindings.md](keybindings.md#drag-to-tile).

A drop on the title bar of a stacked or tabbed container counts as a center drop on
that container.

A drop keeps the sizes you set: a new group or column takes the share of the window or
group it wraps, a window that arrives from elsewhere gets an equal share while the others
keep their proportions, a window moved inside its own column keeps its size, and the
column the window left shares its space out in proportion.

The same rule holds everywhere else a window joins or leaves a column: a keyboard move,
a window sent to another workspace or monitor, a window you close, float or minimize, and
one you tile again or restore. A window that leaves lets the others keep their
proportions; a window that arrives gets an equal share. A column that changes direction
(the layout toggle, or a reorient when a window closes) starts with equal sizes.
