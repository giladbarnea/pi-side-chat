# Changelog

<!-- Pi shows new entries after an update: what's new for the user (improvements, fixes, breaking changes), in one to three short lines. Add yours at the top, under "## Unreleased"; the release writes the version number. -->

## Unreleased

- Autocomplete offers `-h` only inside Herdr, and `--tmux` only inside tmux.

## 0.0.37

- `/side -n <name>` names the side chat's session, and where it opens: the Herdr pane, tab or workspace, or the tmux pane.

## 0.0.36

- Fixed: `/side-attach` accepts the short ID that a row shows. It now has 13 characters, because side chats started within about a minute share the first 8.

## 0.0.35

- In the `/side` view, answers and tool calls appear while the model writes them. The line at the bottom that repeated the newest step is gone.

## 0.0.34

- Fixed: after a failure, `s` and `r` also bring in a good answer from earlier in the same run.
- Fixed: a side chat that you bring back with `/side-attach` keeps the messages from before Pi compacted it, both halves of a cut-off answer, and its own model.

## 0.0.33

- Breaking: Side now needs Pi 1.10 or newer.
- You can continue a side chat that failed: open it, press Enter and send a message. The failure never reaches the main agent, not even with `-s`.
- Fixed: Pi starts even when a Pi update removes something that Side's colors and autocomplete need. They turn off with a warning, and `/side` still works.
