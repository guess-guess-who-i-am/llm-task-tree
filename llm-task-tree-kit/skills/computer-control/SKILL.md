---
name: computer-control
description: Drive the real macOS desktop from the IDE: screenshots, window geometry, mouse clicks, scrolling, keyboard shortcuts and text input, and browser/app control including chrome:// pages. Use when a task needs the actual UI (browser DevTools pages, desktop apps, menus, dialogs) rather than shell commands alone, or when checking what is really on screen.
---

# Computer Control (macOS)

These tools act on the real desktop, not a sandbox. Treat every action as a change to the user's machine: look before acting, act once, then read the result back.

## Permissions first

1. `computer_permissions({action:"status"})` returns `accessibility` and `screenCapture`.
2. If either is false, call `computer_permissions({action:"request"})`. The OS prompts and the relevant System Settings pane opens. The grant belongs to the IDE host binary (the runtime `node` that runs the project service); after granting, restart the service once.
3. `accessibility:false` blocks clicks, typing, shortcuts, window geometry, and app activation. `screenCapture:false` blocks screenshots only.

## Share the machine with the user

These tools run on the user's own desktop, which they are using at the same time. Default to the **background** form: it never moves the shared cursor, never steals focus, and never blocks the user's keyboard.

| Task | Background form | Disturbs the user |
|---|---|---|
| Click a control | `computer_click({x,y,app:"Google Chrome"})` or `computer_press_at({x,y})` | `computer_click({x,y})` moves the cursor |
| Type | `computer_type({text,app:"Google Chrome"})` | `computer_type({text})` types where the user is working |
| Shortcut | `computer_key({keys:"cmd+l",app:"Google Chrome"})` | `computer_key({keys:"cmd+l"})` |
| Press a button | `computer_press_button({app,button})` | `computer_app({action:"activate",...})` |
| Open a page | `computer_app({action:"open_url",...})` (no focus change) | `activate:true` brings the app to the front |

Foreground actions (no `app`, or `activate:true`) wait until the machine is idle. If you get `COMPUTER_USER_ACTIVE`, the user is working: do other work first, or switch to the background form. Do not retry in a loop, and do not wait idle — it is not an error to fix, it is the user's turn.

Background input to the app the user currently has focused still waits when they are actively typing, because those keystrokes would land in their field. Everything else can proceed while they work.

## See before you act

```
computer_windows({app:"Google Chrome"})
computer_screenshot({})              // full screen; or {area:{x,y,width,height}}
view_image({path:"<path from screenshot>"})
```

Use `computer_windows` for real coordinates: click at `position + size/2`. Never guess coordinates from a screenshot alone when the window list gives exact bounds. Screenshot again after acting; the screen is the evidence, not the command exit code.

## Act

```
computer_click({x:640,y:480})                  // left click; count:2 double, 3 triple
computer_click({x:640,y:480,button:"right"})
computer_move({x:640,y:480})
computer_scroll({x:640,y:480,dy:400})          // positive dy scrolls down
computer_type({text:"你好"})                    // click the field first
computer_key({keys:"cmd+l"})                   // cmd/ctrl/alt/shift + key
```

Supported keys: letters, digits, `return`, `tab`, `space`, `escape`, `backspace`, `delete`, arrows, `home`, `end`, `pageup`, `pagedown`, `f1`–`f12`.

Text input goes to the focused field. Click or `computer_key({keys:"cmd+l"})`/`tab` first, then type, then screenshot to verify.

## Apps and browser pages

```
computer_app({action:"list"})
computer_app({action:"activate",app:"Google Chrome"})
computer_app({action:"open_url",app:"Google Chrome",url:"chrome://inspect/#remote-debugging"})
computer_app({action:"quit",app:"Google Chrome"})
```

`open_url` uses the browser's scripting interface, which is the only reliable way to open `chrome://` pages: the `open` command and plain `open -a` do not create them. It makes a window when none exists, opens a new tab and focuses it. Verify with `computer_screenshot` or by reading the tab URL when scripting is available.

## Popups block the UI: notice them instead of waiting

When an action seems to have no effect, or before waiting on a step that should have moved, check for a real dialog instead of waiting blindly:

```
computer_dialogs({})                            // all apps
computer_dialogs({app:"Google Chrome"})
computer_press_button({app:"Google Chrome",button:"允许"})
```

`computer_dialogs` returns modal dialogs, sheets and alerts with their button names and positions. Press the named button through the accessibility API; no coordinate guessing. Ordinary permission and informational popups (allow/deny, save/discard, OK) are handled directly. A popup that is genuinely destructive (delete permanently, pay, submit) follows the confirmation rule below.

System security prompts (the macOS Accessibility / Screen Recording requests) cannot be pressed by any agent: the OS accepts only a human. If `computer_dialogs` shows one, tell the user which switch to grant; once granted, do not ask again for the same permission. After the user grants it, restart the service once if the tool still reports the old state.

## Never stall on a confirmation

A destructive action does not stop the branch. `computer_confirm({action:"request"})` returns immediately with a `confirmationId`; then:

1. Keep doing every remaining piece of work that does not depend on that click.
2. Re-check `computer_confirm({action:"status",confirmationId})` after the user replies or after finishing other work.
3. Retry the action only when it is the only thing left, or when its result is genuinely needed for everything after it.

Do not idle waiting for approval, do not end the task because one step is pending, and do not report the task as finished while an unapproved action is still required.

## Destructive or irreversible actions

Delete, pay, submit, purchase, confirm-dialog buttons, form submissions with real consequences:

1. `computer_confirm({action:"request",actionText:"在结账页点击提交订单",why:"完成任务要求的下单"})` returns a `confirmationId`.
2. Tell the user exactly what will happen, then continue other independent work. The host approves only when the user's own message contains an explicit approval word.
3. Retry the action with `destructive:true` and that `confirmationId`. It is single-use and expires in 15 minutes.

If the tool returns `COMPUTER_CONFIRMATION_REQUIRED`, the user has not approved. Do not retry harder, do not set `destructive:false` to bypass it, and do not claim the action happened.

## Failure reading

- `COMPUTER_PERMISSION_REQUIRED` — grant the named permission, restart the service, retry once.
- `COMPUTER_ACTION_FAILED` — the event was not delivered; re-read the screen, the window may have moved or lost focus.
- `COMPUTER_APPLESCRIPT_FAILED` — Automation permission or a wrong app name; ask before changing system settings.
- Clicks landing on the wrong place are a coordinate problem, not a permission problem: re-list windows and recompute.
