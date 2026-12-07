# Studio feedback patterns (ui-ux-pro-max)

Guided by [ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) (`ux` domain):

| Guideline | Mockora behavior |
| --- | --- |
| Success feedback | Toast after save / create / start / stop / import |
| Silent success = bad | No more empty success paths for route/settings/data |
| Toast auto-dismiss | 4s success/info, 6s errors; dismiss control always available |
| `aria-live` | Toast viewport `polite`; errors use `role="alert"` |
| Confirmation dialogs | Destructive deletes use modal (`alertdialog`), not bare `window.confirm` |
| Loading feedback | Buttons stay disabled via `busy` / `runtimeBusy` during async work |
| Reduced motion | Toast entrance disabled under `prefers-reduced-motion` |

