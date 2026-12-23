---
last_updated: 2026-12-23T11-00
---

# Internals

Design notes for contributors. User-facing behavior is documented in [README.md](README.md); the command grammar is specified in [PARSER_SPEC.md](PARSER_SPEC.md).

## Result delivery — Pi SDK mental model

How a finished run reaches (or hides from) the main agent rests on two Pi SDK channels with very different context semantics:

- **`pi.sendMessage(message, { deliverAs, triggerTurn })`** — custom messages ALWAYS reach the main agent's LLM context eventually. The options form a first-match-wins chain (see `sendCustomMessage` in pi's `dist/core/agent-session.js`):
  1. `deliverAs: "nextTurn"` → buffered in memory, spliced in alongside the user's next prompt; `triggerTurn` ignored; not persisted — lost if the session ends first. Still reaches the agent eventually.
  2. Agent streaming → `"followUp"` queues for after the run finishes; `"steer"` (default) injects after the current tool batch, before the next LLM call. `triggerTurn` ignored. Queues drain before `agent_end` — messages are never dropped.
  3. Agent idle + `triggerTurn: true` → appended and an LLM turn starts immediately.
  4. Agent idle otherwise → silently appended to context; the agent sees it on whatever turn comes next.

  In short: `deliverAs` only matters while streaming; `triggerTurn` only matters while idle.

- **`pi.appendEntry(customType, data)` + `pi.registerEntryRenderer`** — the only channel that renders in the transcript while staying out of LLM context *forever*. Entries are persisted in the session file and re-rendered on reload. The entry's `data` is optional in the type — renderers must guard it.

Default completion writes no entry or message to the parent session. The widget and agent overlay show the response. `-s` sends a hidden custom message with `{ triggerTurn: true }`, steered mid-turn or answered immediately.

Immediate `-s` delivery and late `s` squash delivery share one canonical message builder and use `display: false`. Both paths preserve the selected conversation and `{ triggerTurn: true }` delivery. `transcript.ts` renders old completion entries and messages as zero lines, preventing Pi's fallback renderer from showing them. Detach, attach, and rebase breadcrumbs remain visible.

Errors never take the `sendMessage` channel. A command that cannot start shows its error with `ctx.ui.notify`; without a UI it throws, and Pi prints the error to stderr. The renderer for command-error messages stays for sessions written through 0.0.32.

## Failed turns

A turn that ends in an error, such as a lost connection after Pi's own retries, parks the agent like a finished turn: its child session is intact, so the next message continues the same conversation. The agent is `idle` with `error` set; its row and overlay read as failed until the next message clears the error. The user decides what to do about a failure, so the main agent never hears of one, with or without `-s`: `recordFailure` sends nothing. It sets `pendingSquashMessage` back to `lastAnswer`, the last complete answer before the failed tries, so `s` and `r` bring in the conversation up to that answer; with no answer yet, both are withheld. `findLastAnswer` finds it in the chat's own messages, for a live chat and for an attached one, so it also finds an answer that came earlier in the run that failed, before a message the user sent meanwhile. Text beside a tool call is an answer only when that tool ended the run. Pi doesn't record that, but the timestamps tell: the user's next message is then newer than the tool's result, while a message sent during the tool call is older. When a later turn succeeds, its result takes the usual path.

`runFailure` in `runner.ts` alone decides whether a run succeeded, for a live chat and for an attached one: its last request must have ended by itself and with text. An answer cut off at the output limit counts as failed, as in Pi's own print mode. The last request comes from the chat's own messages (`conversationMessages`, or the session file's branch on attach), never from `session.agent.state.messages` or `buildSessionContext()`: Pi takes a request that it retries, or that was too long or cut off, out of those, so an older answer comes last there, perhaps one inherited from the main agent.

What a failed try said is no answer. Failed requests (`isFailedRequest`: an assistant message with `stopReason: "error"`, perhaps holding part of an answer) stay out of both the squashed text and the rebased conversation; the user's own messages stay in. For tries that ended without an error, such as an empty answer after a tool call, `recordFailure` leaves a marker (`failedTryMarker`) in the conversation, and the squashed text skips what was said before it. A message that Pi refused leaves no marker, since nothing was said. The text of a cut-off answer stays in, because "continue" builds on it. A failed chat that is attached again comes back failed. If Pi had refused its task, the file holds only what the chat inherited; the task then goes ahead of the next message. The row is the user's sign: it stays under the editor, and the `+N more` line counts failed chats it hides. Pi can also reject a prompt before recording it, for example without a login. `promptChild` keeps that instruction and sends it ahead of the next message, so the chat still gets its task and the squashed record stays true. Only a failure outside a turn, such as one while creating the child session, ends the agent, because no usable session is left.

## Squashed message format

The squashed text starts with this sentence:

> The user has dispatched a background sub-agent with a task. The sub-agent is done. The following is the back and forth between them:

A plain `<user_agent>` tag follows it. The tag contains only the model and inherited-context attributes. Its body contains numbered `<user_message>` and `<assistant_response>` tags, indented by two spaces. The first user message contains the original task without the extension's internal process prefix.

One selection rule builds the body. It keeps every user message. Before each next user message, it keeps only the latest assistant response. It applies the same rule after the final user message. A failed try has no response, except the text of a cut-off answer. Tool calls, thinking, tool results, and other message roles stay out.

## Rebase

`r` fast-forwards the raw child conversation onto the dispatching session. Three Pi facts shape the mechanism:

1. The main agent's next LLM call reads the in-memory `agent.state.messages`, not the session file, and the TUI transcript renders from `AgentSession` events, not from the `SessionManager`. Appending entries alone reaches neither.
2. Extensions have no path to the main `AgentSession`, so the state cannot be pushed in place.
3. On `ctx.switchSession()` the host rebuilds both from the file — `agent.state.messages` from `buildSessionContext()` and the transcript from `buildContextEntries()` — while tearing the extension runtime down (`session_shutdown`, then a fresh extension instance).

Delivery therefore appends the processed messages through the session manager (`ctx.sessionManager` is typed `ReadonlySessionManager`, but the runtime object is the writable `SessionManager` — one cast), drops a persisted `pi-user-agents-rebased` breadcrumb entry naming the child session, and calls `ctx.switchSession(<current session file>)`. Not `ctx.reload()` — that one reloads extensions and resources only and never re-reads the session file.

Message processing (`selectRebaseMessages`) keeps the child's history verbatim, with three exceptions: the first user message becomes the plain task (dropping the internal background-process prefix), this extension's own custom messages (`pi-user-agents`) are dropped — they are the one trace of the user-agents machinery — and so are failed requests, which Pi never sends to a model anyway. Everything else the child saw passes through, other extensions' custom messages included.

A child compaction passes through deliberately and lands as a real `compaction` entry mid-file. `buildContextEntries` treats the latest compaction on the path as the context boundary, so after the switch main's LLM context is exactly the child's live context — summary, kept tail, then everything after — while the transcript keeps the full history. Dropping it would instead graft an over-window context onto main and force a fresh, lossy auto-compaction.

Two mechanics make that exact. First, a live compaction emits no message event — only `compaction_end` — so the child subscription captures it there as a synthetic `compactionSummary` message, or the append-only conversation would never contain it. Second, the kept-tail boundary (`firstKeptEntryId`) is a child-session entry id that means nothing in the main session's file; but at `compaction_end` the child's live context is exactly `[summary, kept tail]`, so the capture records `keptTailCount`, and the rebase replay counts back that many context messages to pass the main-session id of the message that starts the tail. The tail may reach past the replayed messages into main's pre-existing context — a child that inherits a nearly full context compacts early — so the delivery prepends main's own per-message entry ids to the count. Failed requests are left out on both sides of that count, and so is a request that Pi repeats after compacting, which the subscription removes from the conversation.

The fast-forward precondition is fingerprint equality: at dispatch the agent stores `JSON.stringify` of the inherited context messages (`[]` for `-i`), and `r` is offered only while the main session's current `buildSessionContext().messages` fingerprint still matches. The live fingerprint is cached per session manager and recomputed only when the branch leaf moves, so TUI-only entries (detach and attach lines) move the leaf, trigger one recompute, and correctly do not block the rebase. One rule covers isolated agents too: their base is empty, so they rebase only onto a still-empty session.

Because the session switch tears the extension down, live widget rows cannot survive it: `r` is withheld while any agent is mid-turn, and the remaining parked and completed agents are detached first through the ordinary detach paths, so every one of them leaves its `Detached session …` breadcrumb before the switch. The switch re-opens the same file, so the session id does not change.

## Child session persistence

Every dispatched agent gets a persisted `SessionManager.create(cwd, undefined, { parentSession })` rather than an in-memory one, so its conversation is an ordinary Pi session file from birth. `parentSession` is a *path*, and it records the main session that dispatched the agent — the same field `/fork` uses, surfaced by `SessionManager.list()` as `parentSessionPath`. There is no API to promote an in-memory session to disk later: `SessionManager` fixes `persist` at construction, and both `_persist()` and `_rewriteFile()` return early when it is false, so `setSessionFile()` on an in-memory manager sets a path and writes nothing.

Two ordering constraints follow from `createAgentSession`:

1. **Build the session while its manager is still empty.** Pi writes the `model_change` and `thinking_level_change` entries only on the empty-session path. Seed messages first and those entries never appear, so a resumed child falls back to `findInitialModel` instead of the model it was dispatched with.
2. **Route the inherited snapshot through the session manager.** Persistence runs off message events, so the old `session.agent.state.messages = inherited` assignment never reached the file. `persistMessages` appends it entry by entry, then the agent state is set to the same list.

That snapshot is already compaction-resolved, so at most one `compactionSummary` leads it. Each role takes its own append method — `appendCompaction`, `branchWithSummary`, `appendCustomMessageEntry`, `appendMessage` — because pi's own compaction and branch bookkeeping locates boundaries by entry type, and a summary written as a plain message entry would be invisible to it. `appendCompaction` wants a `firstKeptEntryId` the replay cannot know, but `buildContextEntries` only consults it for entries *before* the compaction entry; a leading compaction has none, so the value is never read.

The file itself appears on the child's first assistant message (`_persist` defers until then). An agent dispatched with `-i` that never answers therefore leaves nothing behind, while an agent that inherited context has a file immediately.

## Persisted names

The extension was called pi-user-agents until it became pi-side-chat. Names written into session files keep the old prefix: the `pi-user-agents` message type and the `pi-user-agents-{dispatch,detached,attached,rebased}` entry types. So does the `<user_agent>` tag in squashed payloads. Renaming them would orphan existing sessions, because attach reads the dispatch record and the renderers match these types. Names that live only in memory carry the new name (the widget key, the editor decoration symbols), so an old and a new install never share them.

## Detaching

`d` `d` ends the live child session and drops its widget row. The session file is untouched, and the transcript gets a `pi-user-agents-detached` custom entry naming the session id so it can be resumed later. Both detach paths funnel through `closeRunning` and `removeCompleted`, which is where the announcement is made; squashing and session shutdown deliberately do not announce.

## Attaching

`/side-attach <session-id>` reverses a detach. The id (or a unique prefix) resolves in one pass over the whole universe of candidates: the widget's rows (live and completed) united with file names in pi's default session directory for the cwd — the directory every dispatch creates children in. File names, not `SessionManager.list()`, because list() reads every session file whole, gigabytes in a mature project; the union, because a prefix unique among rows could otherwise mask an ambiguity with a detached file, and a live row whose file is not flushed yet must still resolve. A resolved id that is already a row short-circuits to the "View agent?" confirmation and nothing else — the idempotent case. The authority for "is a child of this session" is the child file's header: its `parentSession` path must equal the main session's file. That is the same field `/fork` writes, so a fork of the main session attaches too.

The session file does not persist the dispatch options, so every dispatch writes a `pi-user-agents-dispatch` custom entry into the child — the forwarded pi tokens, the plain task, and the isolate flag. At attach the record replays through the same projections dispatch used (`buildChildResourceLoaderOptions`, `resolveToolOptions`), so `--tools`, `--no-extensions`, `--system-prompt` and friends survive the round trip instead of silently widening back to pi defaults. The model and thinking level deliberately come from the file, not the record: reattachment is pi's own resume path — `SessionManager.open` plus `createAgentSessionFromServices` on a non-empty manager takes `createAgentSession`'s has-existing-session branch — and the file reflects any later changes. A record-less child (dispatched before the record existed, or `/fork`-made) still attaches, with pi's default tools and resources.

The dispatch preamble — built at the dispatch call site, sent verbatim by `runChildTurns`, or its place counterpart for `-h` and `--tmux` children — doubles as the boundary marker: `splitAtDispatchBoundary` finds the last user message carrying any of them and recovers the child's own conversation for the overlay and the inherited base whose fingerprint re-arms the rebase fast-forward. The last, because a child dispatched from a child inherits its parent's preambled prompt too; that grandchild gets a "yet another fork" preamble, chosen when its inherited context already carries a preamble. That holds for every place too. Children dispatched through 0.0.17 carry the old "ephemeral" wording, which stays recognized. The system messages directly before that prompt belong to the child's conversation: Pi persists the child's prompt and tool changes there on its first request, and counting them as base made every reattached child look drifted. The fingerprint compares content, not file bookkeeping: rebuilding custom, compaction, and branch summaries from a session file re-stamps their timestamps (and a branch summary's `fromId`), so `conversationFingerprint` drops those fields or a round-tripped base would never equal main's live context. Without a recognizable boundary (a fork child, or a child whose compaction summarized it away) the whole context attaches and the base is a sentinel that never matches, so `r` stays withheld.

The attached agent parks idle first (`runAttachedTurns` waits for an instruction before running the shared turn loop), and its latest persisted response, unless that request failed, seeds `pendingSquashMessage`, so steering, `s`, and `r` work immediately without a new turn. A successful attach leaves an `Attached session …` breadcrumb — the detach line's counterpart — and both success states end with a "View agent?" confirmation that opens the overlay.

## Herdr and tmux

`h` and `-h` hand a child session to a Pi running in a new [herdr](https://herdr.dev) pane. Both go through `openPiInHerdr` (`herdr.ts`), a thin wrapper over the `herdr` CLI: `pane layout --current` picks the split direction (a wide caller pane splits right, a narrow or tall one down), `pane split --current --cwd <cwd> --no-focus` creates the pane without taking the user's focus, and `agent start <name> --kind pi --pane <id> -- <pi args>` starts pi there and returns once it is ready for input. For `-h tab`, `tab create --workspace $HERDR_WORKSPACE_ID --cwd <cwd> --no-focus` replaces the split, and for `-h workspace`, `workspace create --cwd <cwd> --no-focus`; both return the new root pane, where the same `agent start` runs. The row and start notice name the selected place (`herdr pane`, `herdr tab`, or `herdr workspace`) followed by its root pane id. The agent name is `side-` plus the first 13 characters of the child's session id, which hold a v7 id's complete millisecond timestamp, so names stay unique among live agents. Every command runs with the caller's environment, so `--current` resolves the pane this Pi lives in; both actions are available only under `HERDR_ENV=1`, and the widget hint hides otherwise.

Both paths hand the pane's Pi the parent's launch extension options (see [Child extensions](#child-extensions)), then `forwardedArgsForPane(...)`, the dispatch's forwarded tokens minus two groups: the *inert* options (`role: "inert"` in the option table — the session, approval, offline, and API-key families), which a background run ignores but a real `pi` process would obey (`--no-session` would run the pane ephemeral, `--fork` would open another file), and `--model`, `--provider`, `--thinking`, which the pane's Pi gets explicitly or from its file.

**The move (`h`)** is attach in reverse, for another process, in three steps ordered so that failures cost as little as possible. First the delivery resolves the file — like `/side-attach`, from the session directory listing by exact id; a child that has not answered yet has no file and the move stops here — and splits the pane; a herdr failure at this point leaves the agent untouched. Then the widget ends the agent here: abort, retire, wait for `finished` so the child session is disposed, and keep its row as a completed snapshot. Only then does pi start in the pane, so the file has one writer at a time; the dispatch record's forwarded args replay as CLI flags and the model and thinking level come from the file, as on any resume. A live agent has to be interrupted first. Once the agent is ended, its snapshot row survives whatever happens next — with `paneLabel` set on success, so it renders `herdr pane w1:p3` in place of the status word and withholds `h`, or without it on failure, still squashable. This is the squash pattern: the row persists as the record, and no transcript breadcrumb is written; `d` on the row announces `Detached session …` like any other, which stays true — the file is on disk.

`--tmux` dispatches only; it has no `h` counterpart. `openPiInTmuxPane` (`tmux.ts`) reads the calling pane's size with `display-message -p -t $TMUX_PANE`, applies the same direction rule, and runs `split-window -h|-v -d -t $TMUX_PANE -c <cwd> -P -F '#{pane_id}' pi <pi args>`. `-d` keeps the user's focus, and tmux runs a multi-argument command directly, without a shell, so the preambled task reaches pi as one argument. tmux reports nothing about readiness. The child file is flushed before the split, and nothing in this process touches it afterwards. `--tmux` is available only when `TMUX` and `TMUX_PANE` are set. The row label is `tmux pane <id>`. `runner.ts` maps each place to its launcher in `PLACE_LAUNCHERS`. That table is also the source of the recognized place preambles.

**The dispatch (`-h`, `--tmux`)** never creates an in-process child session, and branches off before the child resource load that only a background child needs. The child's session manager is built as usual (dispatch record, inherited snapshot) plus explicit `model_change` and `thinking_level_change` entries appended after the snapshot: pi resumes a session with the model of whichever comes last on the path, a `model_change` entry or an assistant message, and writes `model_change` itself only on its empty-session path, which the pane's Pi never takes for an inherited context. Without the entries a later `/side-attach` or `/resume` would take the model of main's last answer, or the default. `flushSessionFile` then writes the file to disk, because pi defers a session file until its first assistant message and a snapshot with no assistant message (`-i`, or a main session that has not answered yet) would otherwise exist only in memory; when the snapshot already flushed it, the file is left alone. The pane's Pi runs `pi <launch extension options> <forwarded args> --provider <p> --model <id> --thinking <level> --session <file> "<pane preamble + task>"`: the flags repeat the model and thinking level because an isolated child's file has no messages, and pi then takes the flags over the file. The positional prompt carries `placePreamble(place, forkedBefore)`, which tells the child it is interactive and where: "in a herdr pane beside the main session", "in a herdr tab apart from the main session", "in a herdr workspace apart from the main session", or "in a tmux pane beside the main session", each after "a forked session" or, for a fork of a fork, "yet another forked session". The herdr pane first-fork text is byte-identical to the only pane preamble before it (`PANE_DISPATCH_PREAMBLE`), so older pane children need no legacy form. `splitAtDispatchBoundary` accepts all eight, so attach recognizes the child later. The widget row is a snapshot from birth, with nothing to squash; `-h` and `--tmux` conflict with `-s` at parse time.

## Runtime sharing

Child agent sessions share the parent's `ModelRuntime` instance. This is critical because extension-registered providers (like `claude-bridge`) use a global `Symbol.for` dedup guard — they register once per process and skip subsequent loads. A child session with its own fresh runtime would never receive the provider, leaving it without auth for bridge-backed models.

The shared runtime is extracted from the parent's `ModelRegistry` facade (`ctx.modelRegistry`) which wraps a `ModelRuntime` as a plain `.runtime` property.

## Child extensions

A child loads the extensions its parent loaded. Settings discovery covers configured extensions, but `pi -e <path>`, `pi --no-extensions` and `pi --no-mcp` live only in the parent process's arguments. `parentExtensionArgs` re-reads them from `process.argv` with Pi's own parser and resolves local `-e` paths against the launch directory, as Pi does. Every child path puts them before the dispatch's forwarded options, as on one pi command line: the background child's resource loader, `/side-attach`, the `--tmux` pane, and both herdr pane paths. A background child registers Pi's `codemode` and `mcp` built-ins as the CLI does, so a parent's `--no-mcp` disables MCP there too; a pane child gets the flag on its real pi command line. The dispatch's `-e` adds extensions, and its `--no-extensions` drops configured ones while explicit `-e` paths still load, as in pi.

The shared runtime alone is not enough. It carries the parent's providers, but a `-e` extension's tools, commands, and hooks exist only where the extension loads.

## Model name & alias resolution

User-defined model aliases (`name` in `models.json` `modelOverrides`) take precedence: `-m opus` resolves to `claude-bridge/claude-opus-4-6` directly, without ambiguity. Other model values must exactly match a live model ID or canonical `provider/id` reference before the extension calls the SDK's `resolveCliModel`. Partial and custom model IDs are rejected.

> **Note (known issue):** `enabledModels` (i.e., “Scoped models”) currently have no special role in how the extension resolves models. They should be promoted to the same precedence level as user-defined model names in a future fix.

Exact names should be unique: duplicate aliases silently select the first model, and an exact alias match currently ignores `--provider`, even if it names another provider.

## Editor: coloring and completion details

### When Pi's editor lacks a member

Coloring and completion call editor members that are mostly private, so a Pi update can remove one. `editor-support.ts` lists them all, and every editor is checked against that list before it is patched. If one is missing, Side leaves the editor and Pi's completion provider untouched and shows one warning, once per load of Side. The warning waits until Pi has drawn a resumed session's messages, so it lands below them; `queueMissingMembersNotice` explains the timing. `/side` itself does not depend on the editor. A new use of an editor member belongs in that list.

### Semantic command coloring

While you type, the editor paints `/side` lines from the same semantic scan that drives submission parsing (see `PARSER_SPEC.md` §11): the command in the theme's `accent`, recognized leading options in `syntaxType`, and valid values (quotes included) in `syntaxString`. Invalid thinking levels, unresolved model IDs or aliases, and unknown provider or tool names use `error`, including blocked Pi options such as `-c`/`--continue` and `-p`/`--print`, plus options typed after the task prose has begun — along with their values. Validation comes from Pi's argument parser, model resolver, and live catalogs rather than a second editor grammar. Prose, unknown dash-words, quoted spans, and escaped words stay plain. All colors come from the active Pi theme, so custom themes and hot reload apply automatically.

### Eager argument completion

Type `/side -` and the option menu opens immediately — no Tab is required. Short and long aliases appear separately, while using either one hides the whole semantic option from later menus. Once you begin the task prose, quoted text, or an escaped dash, the option menu stays off.

The finite value menus are thinking levels, live providers, live models, and the session's live tool catalog. Models from the configured `enabledModels` scope lead the model menu, before and while you type; a query filters and ranks the scoped and the other models separately by Pi's fuzzy relevance. The extension cannot tell a `models.json` alias from a built-in name (Pi gives every model a `name`), so aliases lead only when they are scoped. The version tiebreak groups references equal except for one number, case-insensitively, anywhere in the reference. Dotted and dashed multi-part numbers stay in separate sets; a single-part number can compare with either (`opus-5` before `opus-4-5` or `opus-4.5`). A higher version takes an earlier place only when Pi gives equal fuzzy scores after numeric lengths are normalized in the reference and display name. This preserves real alias relevance, such as `best` beating a scattered name match, while ignoring score differences due solely to version length. Other number runs stay equal, so suffixes work too (`writer.palmyra-x5-v1:0` before `x4-v1:0`, `qwen3.6-35b-a3b` before `qwen3.5-35b-a3b`). A query with a digit keeps the original fuzzy order because the digit takes part in the match. `--provider` narrows the model menu for either `-m` or `--model`. A completed boolean, thinking level, provider, or model leaves exactly one trailing space.

`--tools`/`-t` and `--exclude-tools`/`-xt` complete one comma-delimited segment at a time. Accepting `grep` produces `--tools grep│` — the menu closes without inserting a space or comma. Type `,` to open the next segment immediately; already selected tools are omitted. Type a normal space when the tool list is finished. In `--tools`, a `+name`/`-name` entry keeps its sign: `+gr` completes to `+grep`.

Free-form values are guarded instead of guessed. Selecting `--system-prompt` produces `/side --system-prompt "│" `, with the cursor between the quotes and the trailing separator already preserved.

`--extension`/`-e`, `--skill`, and `--prompt-template` are path-valued. Accepting one from the option menu eagerly opens filesystem completion inside its guarded quotes, and manually typing an exact path option plus its value-boundary space opens the same menu without Tab. Directories continue traversal inside the quotes; accepting a file finishes the quoted path and moves the cursor after the outer space. Completion in the middle changes only the active fragment and preserves everything after it.

Installed skills and prompt templates also appear as named shortcuts from public `pi.getCommands()` entries. Selecting one inserts its public `sourceInfo.path`, while arbitrary filesystem entries remain available in the same menu. Extensions stay filesystem-only because command-backed extension discovery is incomplete. No theme path menu is offered: singular `--theme <path>` remains blocked, while `--no-themes` remains supported and is forwarded to the child.
