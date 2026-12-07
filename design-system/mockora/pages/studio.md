# Studio page overrides (Mockora)

Overrides `MASTER.md` for the interactive mock studio.

## Layout
- Compact three-pane IDE: sidebar ~228px · editor fluid · logs ~300–340px
- Top bar ~42px — brand mark ~1rem, not hero-scale
- Underline tabs (not fat pills); small buttons; tight list rows
- One primary CTA per region (Start mock / Save route)

## Color (brand-preserving)
Keep Mockora mint/lime accents on a deeper slate-green canvas (not generic Inter slate).
- Accent run green for live/primary
- Method chips: GET blue-teal, POST green, PUT amber, DELETE coral, WS violet-muted

## Interaction
- Toasts for success/error; modal confirms for destructive deletes
- Focus rings 2px accent with offset
- Hover transitions 160–220ms; honor `prefers-reduced-motion`

## Typography
- Brand mark only: Fraunces (topbar wordmark / empty hero name)
- All studio chrome (section titles, dialogs, labels, buttons): Manrope
- Paths / methods / API keys / logs: monospace
- Do not use display serif for “Environment settings” or other panel headings
