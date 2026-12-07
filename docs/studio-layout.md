# Studio layout

Every panel in the studio resizes by dragging, and the sizes are remembered per browser (localStorage).

| Boundary | Drag | Min / max | Stored under | Default |
| --- | --- | --- | --- | --- |
| Left panel and editor | horizontally | 200px to the smaller of 560px and half the window | `mockora.sidebar` (also holds collapsed) | 260px |
| Editor and right panel | horizontally | 280px to 720px, leaving the editor at least 400px when the window allows it | `mockora.right-panel` | 380px |
| Logs and output, inside the right panel | vertically | 72px for the list, 120px for the output | `mockora.logs-split` | none: the list is as tall as its rows need, up to 40% of the panel, and the output sits right under it |

Each boundary is a `role="separator"` with `aria-orientation` and `aria-valuenow`. Focus it and use the arrow keys (16px a step, Shift for 48px), Home and End for the limits. Double-click resets it to the default. Dragging a boundary never changes the others, and a stored size is held to what fits in the current window, so a saved width is never lost by resizing the window.

The studio fills the window and each panel scrolls inside it, so the layout does not depend on how many routes the left panel lists. Under 1100px the panels stack, the vertical boundaries are hidden and the Logs / output boundary still works.

One component, `Splitter`, drives all three; the sizes and limits live in `lib/sidebar-layout.ts` and `lib/panel-layout.ts`.
