# Changelog

<!-- Pi shows new entries after an update: what's new for the user (improvements, fixes, breaking changes), in one to three short lines. Add yours at the top, under "## Unreleased"; the release writes the version number. -->

## Unreleased

- Breaking: Side now needs Pi 1.10 or newer.
- You can continue a side chat that failed: press Enter and send it a message. The main agent no longer hears about the failure. `-s`, `s` and `r` bring in only the result, once a try succeeds.
- Fixed: Pi starts even when a Pi update removes something that Side's colors and autocomplete need. They turn off with a warning, and `/side` still works.
