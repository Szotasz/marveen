# Custom dashboard theme (optional, install-local)

The dashboard ships with a light and a dark theme. An install can add a third one of its own,
without editing `web/style.css` (which an update would overwrite): one CSS file in the install's
`store/` folder. Without that file nothing changes.

## How to use it

0. The custom theme is off by default. To turn it on, set `DASHBOARD_CUSTOM_THEME=1` in the install's
   `.env` and restart the dashboard. While it is off, the file below is never read. Turn it on only
   on an install where no other local process can write to the `store/` folder.
1. Create `store/custom-theme.css` in the install (next to `store/claudeclaw.db`).
2. Make `/* marveen-custom-theme */` its first line, exactly as written here. It has to start at the
   very first byte of the file: no space or empty line before it, and no BOM (save the file as UTF-8
   without BOM). A file that starts with anything else is ignored, and the dashboard log says so once.
3. Put one `[data-theme="custom"] { ... }` block under it that overrides the color tokens (list below).
4. Reload the dashboard. The theme toggle at the bottom of the sidebar now cycles
   light -> dark -> custom (the custom state shows a palette icon). The choice is remembered in the
   browser like the light/dark one.

No restart is needed: the file is checked on every page load. To turn the theme off, delete or
rename the file; a browser that had "custom" selected falls back to its system light/dark
preference and returns to the custom theme if the file comes back.

## A minimal example

```css
/* marveen-custom-theme */
[data-theme="custom"] {
  color-scheme: dark;      /* native form controls and scrollbars */
  --theme-base: dark;      /* dark | light: see below */

  --bg: #10141c;
  --bg-card: #161c27;
  --bg-card-hover: #1d2533;
  --bg-input: #1d2533;
  --bg-modal: #161c27;
  --bg-code: #1d2533;
  --text: #e9eef6;
  --text-secondary: #b4bfcf;
  --text-muted: #8391a7;
  --text-dim: #a3afc1;
  --border: #2a3445;
  --border-focus: #7cc4ff;
  --accent: #7cc4ff;
  --accent-hover: #a5d6ff;
  --accent-soft: rgba(124, 196, 255, 0.14);
  --on-accent: #0b1220;    /* text on --accent backgrounds: dark, because this accent is light */
}
```

## Tokens

The file sits on top of the light theme's `:root` tokens, so any token it leaves out keeps its
light value. A dark theme should therefore set at least the backgrounds, text and border.

| Token | What it colors |
|-------|----------------|
| `--bg` | page background |
| `--bg-card`, `--bg-card-hover` | cards, sidebar, panels (and their hover) |
| `--bg-input`, `--bg-modal`, `--bg-code` | form fields, dialogs, code blocks |
| `--text`, `--text-secondary`, `--text-muted`, `--text-dim` | body text down to labels; `--text-dim` is dimmed text that still has to be read |
| `--border`, `--border-focus` | borders, focus ring |
| `--accent`, `--accent-hover`, `--accent-soft` | buttons, active items, highlights |
| `--on-accent` | text and icons drawn ON an `--accent` background (default white) |
| `--danger`, `--danger-hover`, `--danger-soft` | errors, destructive actions |
| `--success`, `--success-soft`, `--info`, `--info-soft` | status colors |
| `--shadow-sm`, `--shadow-md`, `--shadow-lg` | shadows |
| `--theme-base` | `dark` or `light`: tells the dashboard's scripts which kind of design this is (the team graph canvas uses it). Missing or anything else counts as `light`. |

Keep `--on-accent` readable on `--accent` (WCAG AA asks for 4.5:1 for normal text). A light accent
with the default white text is the most common contrast mistake.

While the custom theme is active the page has `data-theme="custom"` and `data-theme-base="dark"`
or `"light"` on `<html>`, so the file can also target single components, e.g.
`[data-theme="custom"] .kanban-card[data-priority="urgent"] { --card-tint: rgba(...); }`.
The dark theme's few hard-coded component rules (`[data-theme="dark"] ...` in `web/style.css`:
kanban priority tints, SSH key badges, a spinner, the connectors.hu banner) do not apply to the
custom theme; a dark custom theme that wants them copies them with the `[data-theme="custom"]`
selector.

## Security notes

- The file is read from one fixed path, `store/custom-theme.css`. Nothing in the request chooses
  the path; there is no path parameter.
- It counts only if it is a regular file between 1 byte and 256 KiB and the only name of that
  file. A symlink, a hard link (a file with a second name anywhere on the disk), a directory, an
  empty or a larger file is ignored exactly as if it were missing. The server opens the file once,
  checks it on the open descriptor and reads it from that same descriptor.
- What it read is served only if it starts with the `/* marveen-custom-theme */` line, so another
  file that ends up at this path is not served.
- It is served at `/custom-theme.css` as `text/css`, public like `/style.css` (the login screen is
  themed too). Do not put anything secret in it.
- Its content is not filtered. It is the owner's own file in the install's private `store/`, with
  the same trust as `web/style.css`. Like any stylesheet it can load images or fonts from other
  sites (`url(...)`); a theme that should not contact the internet keeps every color inline.
- **A theme is trusted code.** The dashboard sends no Content-Security-Policy, so the theme's CSS
  applies without limits to the logged-in dashboard and the login screen. Attribute selectors with
  `url(...)` can send values from the page to another site, and `::before`/`::after` with
  `content:` (or `display: none`) can change what you read on a page where you approve actions.
  Install only a theme you wrote yourself or have read line by line.
