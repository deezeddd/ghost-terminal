# ghost-term v2

A native-feeling macOS floating terminal for Claude Code.
Real vibrancy material, real traffic lights, Antigravity keybindings.

## Setup (one time — needs Node.js)

```
cd ghost-term
npm install
npx electron-rebuild
npm start
```

## Shortcuts (matched to Antigravity / VS Code)

| Action                    | Key        |
| ------------------------- | ---------- |
| Toggle terminal (global)  | Ctrl + `   |
| Toggle (backup)           | Option + Space |
| New terminal tab          | Cmd + Shift + ` |
| Close tab                 | Cmd + W    |
| Next tab                  | Ctrl + Tab |
| Clear terminal            | Cmd + K    |
| Find in terminal          | Cmd + F    |
| Zoom in / out / reset     | Cmd + = / Cmd + - / Cmd + 0 |
| Copy                      | select text (auto) or Cmd + C |
| Paste                     | Cmd + V or right-click |

## Behavior

- Ctrl+` works from ANY app — the window drops to the top of the
  screen your cursor is on, on any Space, over full-screen apps.
- "stick" switch off = free-floating draggable window instead.
- Fade slider = whole-window opacity.
- Window stays visible when you click other apps (copy from
  anywhere, click back, paste).

Type `claude` in a tab to start Claude Code.
