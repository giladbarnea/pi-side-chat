# Changelog

<!-- Pi shows new entries after an update: what's new for the user (improvements, fixes, breaking changes), in one to three short lines. Add yours at the top, under "## Unreleased"; the release writes the version number. -->

## Unreleased

- Breaking: Side now needs Pi 1.10 or newer.
- You can continue a side chat that failed: open it, press Enter and send a message. The failure never reaches the main agent, not even with `-s`.
- Fixed: Pi starts even when a Pi update removes something that Side's colors and autocomplete need. They turn off with a warning, and `/side` still works.
