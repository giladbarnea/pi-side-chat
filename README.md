<div align="center">

# Side

> **Your own side chats, while your agent keeps working.**

[![Pi extension](https://shieldcn.dev/badge/pi-extension.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![npm version](https://shieldcn.dev/npm/%40giladbarnea%2Fside.svg?variant=secondary)](https://www.npmjs.com/package/@giladbarnea/side)
[![CI tests](https://shieldcn.dev/github/ci/giladbarnea/pi-side-chat.svg?workflow=test.yml&branch=main&variant=secondary)](https://github.com/giladbarnea/pi-side-chat/actions/workflows/test.yml)
[![Pi 1.10 and 1.11](https://shieldcn.dev/badge/Pi-1.10_%7C_1.11.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![TypeScript](https://shieldcn.dev/badge/typescript.svg?logo=typescript&variant=secondary)](https://www.typescriptlang.org/)
[![tested with Bun](https://shieldcn.dev/badge/tested_with-Bun.svg?variant=secondary)](https://bun.sh/)
[![MIT license](https://shieldcn.dev/github/license/giladbarnea/pi-side-chat.svg?variant=secondary)](https://github.com/giladbarnea/pi-side-chat/blob/main/LICENSE)

Pi extensions give your agent subagents. Side gives **you** your own: side chats you start mid-turn, watch live and steer. Their results stay out of the main agent's context until you bring them in.

</div>

---

## Install

```sh
pi install npm:@giladbarnea/side
```

Pi 1.10 & 1.11 · zero config. Coming from `pi-user-agents`? Remove it first: both load their own widget.

---

## Why

You're watching your agent grind through phase 1, and you already know what phase 2 needs. Steering derails the work in progress; waiting means carrying the thought for twenty minutes. Now there's a third option:

```
/side plan the next phase and write it to phase-2.md
```

A side chat forks off with the current conversation as its memory and gets to work, while your main agent keeps going, none the wiser.

---

## The loop

- **Dispatch:** `/side <task>` starts a side chat in the background, knowing everything the main agent knows. `-i` starts it with a blank slate. Start as many as you like.
- **Watch:** each side chat gets a row under the editor: status, task, model, turns, tool uses, time, and a one-cell context meter. `←` or `↓` focuses it; `Enter` opens the live conversation.
- **Steer:** `Enter` in the overlay sends a message mid-turn, or starts another turn once it's idle or its request failed. `Ctrl+x` interrupts only the current turn.
- **Detach:** `d` twice stops it and keeps its session. Resume it later with `/resume`, or bring it back as a side chat with `/side-attach <id>`.

[![The side chats widget under the editor](https://raw.githubusercontent.com/giladbarnea/pi-side-chat/main/screenshots/below-editor-widget-2.png)](https://raw.githubusercontent.com/giladbarnea/pi-side-chat/main/screenshots/below-editor-widget-2.png)

[![The side chat overlay over the main conversation, with its squash and detach keys](https://raw.githubusercontent.com/giladbarnea/pi-side-chat/main/screenshots/overlay-2.png)](https://raw.githubusercontent.com/giladbarnea/pi-side-chat/main/screenshots/overlay-2.png)

---

## No trace, unless you say so

By default, the main agent never learns a side chat happened. Ask one ten questions and the main agent's context doesn't move. When a result earns its place, bring it in:

- **Squash (`s`, or dispatch with `-s`):** delivers a compact record: every message you sent and the final answer to each, with no thinking or tool traffic. Early turns survive even if the side chat compacted its own context.
- **Rebase (`r`):** appends the side chat's whole conversation to the main session, as if you had prompted the main agent all along. Like a git fast-forward, it works only while the main conversation hasn't moved since the dispatch.

**A failed side chat leaves no trace either,** not even with `-s`. Its row shows a red ✗ and the error. Send it a message to try again, or bring in the answers it gave before the failure with `s` or `r`. The failure itself never goes in.

---

## Give it a pane

- **herdr:** inside [herdr](https://herdr.dev), `h` opens an idle or finished side chat as an ordinary Pi in a new pane, with the same model, thinking level and tools. `/side -h <task>` starts one there directly, or in a new `tab` or `workspace`.
- **tmux:** inside [tmux](https://github.com/tmux/tmux), `/side --tmux <task>` starts one in a new tmux pane.

---

## Configure each dispatch

Each side chat takes the `pi` CLI's own flags. Options come first; everything after them is your task, verbatim.

```
/side -m opus --thinking high design the caching layer
/side --tools read,grep,find audit the error handling in src/
```

- **Autocomplete without Tab:** type `-` and a menu opens with the models, providers, thinking levels, tools and paths that exist.
- **Checked as you type:** valid options take your theme's syntax colors; a blocked option or a model that doesn't resolve takes the error color before you press Enter.
- **Durable sessions:** every side chat is a real Pi session file, listed in `/resume` and `pi -r`.

---

## Reference

| Flag | Effect |
|---|---|
| `-i`, `--isolate` | Start without the conversation snapshot |
| `-s`, `--squash` | Squash the result into the main context once it succeeds |
| `-h`, `--herdr` [`pane`\|`tab`\|`workspace`] | Start in a new herdr pane (default), tab or workspace |
| `--tmux` | Start in a new tmux pane |
| `-n NAME`, `--name NAME` | Name the Pi session and each new Herdr pane, tab or workspace, or the new tmux pane. Quote names with spaces. |
| `-m MODEL` | Model for this side chat (Pi's `--model`) |
| *pi CLI options* | Forwarded: `--thinking`, `--tools`, `--system-prompt`, … |

| Where | Key | Action |
|---|---|---|
| Editor | `←` / `↓` | Focus the widget |
| Widget | `↑` `↓` · `Enter` | Select · open the overlay |
| Overlay | `Enter` | Steer, or start another turn when idle or failed |
| Overlay | `Ctrl+o` | Expand or collapse tool rows (Pi's expand key) |
| Widget, overlay | `Ctrl+x` | Interrupt the current turn |
| Widget, overlay | `s` · `r` | Squash · rebase into the main context |
| Widget, overlay | `h` | Open in a new herdr pane |
| Widget, overlay | `d` `d` | Detach, keeping the session |
| Widget, overlay | `c` · `i` | Copy the latest response · the session ID (macOS) |
| Widget, overlay | `Esc` | Back |

**Good to know:** `-h`, `--tmux` and `-s` conflict with each other. Some accepted `pi` options (the session, approval, offline and API-key families) parse but have no effect on a background run. The overlay omits thinking and caps very large tool outputs.

The full grammar is in [PARSER_SPEC.md](PARSER_SPEC.md); design notes on delivery, squash, rebase, attach and herdr are in [INTERNALS.md](INTERNALS.md).

### Works well with

- [`@giladbarnea/pi-simple-team`](https://github.com/giladbarnea/pi-simple-team): Simple Team gives your agent teammates; Side gives you side chats. While a side chat is live, its team calls draw with Simple Team's own renderers in the overlay.
- [`@giladbarnea/pi-pretty-bash`](https://github.com/giladbarnea/pi-pretty-bash), [`@giladbarnea/pi-pretty-codemode`](https://github.com/giladbarnea/pi-pretty-codemode), [`@giladbarnea/pi-wake`](https://github.com/giladbarnea/pi-wake), [`@giladbarnea/pi-self-context-meter`](https://github.com/giladbarnea/pi-self-context-meter), [`@giladbarnea/pi-keep-cache-warm`](https://github.com/giladbarnea/pi-keep-cache-warm) and [`@giladbarnea/pi-self-edit-context`](https://github.com/giladbarnea/pi-self-edit-context): while a side chat is live, their rows draw in the overlay as in your main transcript.
- [`@giladbarnea/pi-context-auto-heads-up`](https://github.com/giladbarnea/pi-context-auto-heads-up): side chats don't move the main agent's context, so they don't bring its next heads-up closer.
- [`@giladbarnea/pi-time-sense`](https://github.com/giladbarnea/pi-time-sense): a side chat keeps the clock of the session you dispatched it from.

---

## Development

```sh
npm ci
bun test
```

Heavily inspired by [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents).
