# Inline TUI Specification

Status: Proposed — target behavior for the inline terminal client.

Applies to `packages/tui/src/mini`, the inline CLI host in `packages/cli`, shared TUI/config/theme helpers, and related tests.

Normative terms: **MUST**, **MUST NOT**, **SHOULD**, and **MAY** have their usual meaning.

---

## 1. Purpose, product decisions, and exclusions

### 1.1 Product goal

The inline TUI is the default terminal experience for `ocgnull`. It uses split-footer rendering: the conversation is written into normal terminal scrollback, while the prompt, status line, permissions, forms, pickers, and overlays occupy a mutable area at the bottom of the terminal. It never enters the alternate screen.

The fullscreen TUI remains available through an explicit mode selector. Apart from the exclusions in §1.2, every user-facing capability, command, workflow, setting, and recovery path in the fullscreen TUI MUST have an inline equivalent. Layout MAY differ where required by the inline renderer: overlays replace side-by-side panes, terminal-native scrollback replaces a managed transcript viewport, and all interaction is keyboard-first.

### 1.2 Explicit inline exclusions

| Area | Inline behavior |
| --- | --- |
| Session tabs and multi-session UI | No session tab strip, multi-open-session model, tab reorder/cycle/close/reopen UI, or background-session attention. One session is active at a time. `/sessions` switches sessions and resynchronizes on return (§7). |
| Other tab strips | No composer tab strip or subagent tab strip. Shell, scripts, subagents, and terminals remain available through list/detail inline surfaces with the same actions (§12.6, §15.2). |
| Media UI | No image or video rendering in transcripts or previews, no attachment image previews, galleries, media viewer, picture-in-picture, or `rich_media` feature. Attachments can still be added and sent; UI presents metadata only. Image diffs present text metadata only. See §12.8. |
| External TUI plugins | Inline does not discover, install, load, or execute external TUI plugins, their routes, slots, dialogs, panels, keymaps, commands, or markdown renderers. All built-in feature-plugin behavior is implemented natively in inline. Server plugins are unaffected. See §14. |
| Side-by-side panes | No docked sidebar, terminal pane, or side-panel diff layout. Sidebar, diff, terminal, and built-in plugin pages open as full-height inline surfaces/overlays. See §15. |
| Mouse interaction | No terminal mouse capture or mouse-driven hover/click behavior. Terminal-native selection stays available. All actions MUST be reachable by keyboard, command palette, or slash command. |
| Inactive sessions | No background event tracking, status indicators, attention notifications, or pending-request UI for inactive sessions. |

### 1.3 Retained surfaces

This specification does not change:

- Fullscreen TUI behavior (`ocgnull --fullscreen`), including its tabs, media, external TUI plugins, mouse handling, and side-by-side panes.
- Browser UI, macOS `.app`, `ocgnull serve`, `ocgnull acp`, and noninteractive `ocgnull run`.
- Server ownership of sessions, tools, permissions, forms, MCP, providers, worktrees, and persistence.
- Server-side plugin behavior. Server plugins that register commands, agents, tools, MCP servers, or events remain usable through normal server APIs.
- Existing profile isolation (`OCGNULL_HOME`), authentication, egress, and privacy boundaries.

### 1.4 Fullscreen parity summary

| Capability | Inline requirement |
| --- | --- |
| Session switch/list/open/projects/worktrees/`/cd` | Full feature parity, one active session at a time |
| New/clear/rename/delete/pin/fork/compact/undo/redo/background/interrupt | Full feature parity |
| Prompt, queue/steer, history, stash, drafts, editor context, skills, mentions | Full feature parity |
| Permissions, autoaccept, forms, conditional/pattern fields | Full feature parity |
| Models, agents, variants, favorites/recent, provider connections/OAuth/keys/commands | Full feature parity |
| Usage limits and warnings, MCP management, onboarding | Full feature parity |
| Transcript rendering, streaming, subagents, shell/scripts, errors, retries | Full feature parity, minus media and tabs |
| Historical transcripts, timeline, find, load older, revert, copy, export | Full feature parity, settings-driven |
| Diff viewer | Full feature parity as an inline overlay; image diffs show metadata/text only |
| Sidebar content | Inline sidebar overlay with full content/action parity |
| Embedded terminal and TUI client-MCP tools | Inline terminal overlay when server capability and experiment enable them |
| Built-in plugin features | Native inline implementations |
| External TUI plugins | Fullscreen-only; handled gracefully inline |
| Settings, themes, keybindings, notifications, debug/status/help/pair | Full feature parity for inline-applicable settings and commands |

---

## 2. Terminology

- **Inline TUI / inline mode:** The default split-footer terminal client.
- **Fullscreen TUI / fullscreen mode:** The existing alternate-screen client, selected with `--fullscreen`.
- **Split-footer:** OpenTUI renderer mode with normal terminal scrollback above and a mutable footer at the bottom.
- **Footer:** The bottom region owned by the inline runtime. It contains the prompt, status/hints, and whichever inline surface is active.
- **Inline surface / overlay:** A keyboard-driven inline UI (list, document, input, confirmation, form, diff, terminal, history) rendered in the footer. A full-height surface occupies the available terminal height but never uses the alternate screen.
- **Inline-managed transcript:** Transcript rows written by the inline renderer that can be replayed or re-rendered through the renderer’s split-footer replay path using current settings.
- **Terminal scrollback:** History already present in the user’s terminal and terminal-owned scrollback. Inline MUST NOT rewrite or recolor history from before launch.
- **Active session:** The single session currently loaded, displayed, and subscribed to by the inline runtime.
- **Fresh session context:** A blank prompt context that has not yet created a server session, created lazily on first submission (used by `/new`, `/clear`, `/open` project selection, and a new `--session` ID).
- **History surface:** A mutable inline surface used for scrolling and acting on historical transcript entries with expandable groups, search highlighting, and message actions.
- **Built-in feature:** A feature shipped in the TUI binary (`/diff`, `/btw`, `/stats`, `/plugins`, sidebar, notifications, goal, Mermaid, LaTeX, diff viewer, etc.).
- **External TUI plugin:** A locally configured or package-installed TUI plugin using the TUI plugin API. Excluded from inline.
- **Server plugin:** A plugin running in the ocgnull server. It remains active regardless of terminal mode.
- **Replay / re-render:** Fetching session history from the server and rendering it again into the inline-managed transcript using the current inline settings.

---

## 3. Entry points and command line

### 3.1 Mode selection

| Invocation | Behavior |
| --- | --- |
| `ocgnull` | Starts the inline TUI (default). |
| `ocgnull --fullscreen` | Starts the existing fullscreen TUI unchanged. `--fullscreen` is a root-command flag. |
| `ocgnull mini` | Backwards-compatible alias for the inline TUI. Accepts the inline flags below. |
| `ocgnull serve`, `ocgnull run`, `ocgnull acp`, `ocgnull models`, `ocgnull service …`, other subcommands | Unchanged. |

- `ocgnull --help` MUST document the inline default, its flags, and `--fullscreen`.
- `ocgnull mini --help` MUST be equivalent to inline help and MUST fail with a clear option error if `--fullscreen` is passed.
- Directory handling follows the existing root command: an optional positional directory is validated as an existing directory and becomes the working directory; an unknown path/command prints help with a validation error instead of treating it as a command.

### 3.2 Inline flags

The inline mode MUST accept the union of the relevant root and existing Mini flags:

| Flag | Requirement |
| --- | --- |
| `[directory]` | Validate directory and `chdir` before resolving config, server, and session. |
| `-c`, `--continue` | Continue the latest session for the resolved location. |
| `-s`, `--session <id>` | Continue an existing session, or reserve `<id>` for the new session created on first submission. |
| `--fork` | Fork when continuing; MUST require `--continue` or `--session`. Forks before rendering/continuing the session. |
| `-p`, `--prompt <text>` | Initial prompt. Piped stdin is combined with this prompt using the existing concatenation rule (`piped + "\n" + prompt`). |
| `-m`, `--model <provider/model[#variant]>` | Initial model and optional variant; invalid format is a usage error. |
| `--agent <id>` | Initial agent override. |
| `--replay`, `--no-replay` | Override `mini.replay` for this run. |
| `--replay-limit <n>` | Positive integer override for `mini.replay_limit`; selects windowed history for this run. |
| `--auto`, `--yolo`, `--dangerously-skip-permissions` | Enable autoaccept permissions for this run (`--yolo` and `--dangerously-skip-permissions` stay hidden aliases). |
| `--standalone`, `--server <url>` | Existing server connection modes (private server vs explicit server). Mutually exclusive. |
| Existing global flags (`--print-logs`, etc.) | Preserve existing semantics. |

Validation errors MUST be reported before entering raw terminal mode and exit non-zero.

### 3.3 Terminal requirements

- Inline requires a TTY on stdout. Non-TTY stdout MUST fail with a clear error.
- Interactive input uses stdin when it is a TTY; otherwise it opens the controlling terminal (`/dev/tty`, or `CONIN$` on Windows) as the existing Mini host does.
- Terminal suspend (`Ctrl+Z` / configured `terminal.suspend`) is supported on platforms where the fullscreen TUI supports it: the renderer releases the terminal, the process suspends, and the renderer resumes after `SIGCONT`.

### 3.4 Target resolution and startup order

1. Resolve CLI arguments, directory, config, and server connection.
2. Resolve the target session/location/model/agent while preserving existing target/location resolution semantics:
   - `--continue`: resume the latest non-archived session for the resolved location; if none exists, open a fresh session context.
   - `--session` existing: resume it.
   - `--session` missing: open a fresh session context reserving that exact ID; `--fork` with a missing session is an error.
   - Neither flag: open a fresh session context at the configured new-session location.
   - `--fork` with a resolved existing session: fork it before displaying it.
   - `--model`/`--agent` override the initial selection for the resumed or fresh context.
   - A fresh session context does not display an empty server session; create the server session (with any reserved ID and session environment) on first submission.
3. Start the split-footer renderer and show the prompt/loading state as soon as possible.
4. Load configuration, session catalogs, history, pending permissions/forms, and queued prompts; render the active session.
5. If an initial prompt was supplied, submit/enqueue it once the runtime and session are ready.

Startup MUST recover from transient server failures using the same retry/reconnect behavior as the desktop/fullscreen clients. A migration in progress MUST show progress in an inline notice or surface instead of failing silently. Any terminal handoff/preflight from server startup MUST finish before the inline renderer paints and MUST NOT leave alternate-screen artifacts.

### 3.5 Exit and resume output

- Exit is available via `/exit`, `/quit`, `/q`, the configured `app.exit` binding, and existing two-press/Ctrl-C semantics.
- On exit, if `mini.splash` is `show`, print the session resume command using the default inline entry: `ocgnull -s <session-id>` (never a fullscreen command unless the session was opened in fullscreen).
- Exit MUST flush pending output, close event streams without interrupting server work, restore terminal title if changed, clear OSC 7501 program status, and leave the terminal in normal usable state.

---

## 4. Architecture and boundaries

### 4.1 Code boundaries

- The inline frontend lives under `packages/tui/src/mini` and is exported through `@opencode/tui/mini` (`runMiniFrontend` / `MiniFrontendInput`).
- The CLI host lives in `packages/cli/src/mini.ts`, `packages/cli/src/mini-host.ts`, and the root command handler.
- **Import boundary:** the inline bundle MUST remain independent of `@opencode/core`, `@opencode/server`, and `@opencode/cli` in both direct imports and the bundled graph, as enforced by `packages/cli/test/import-boundaries.test.ts`. It communicates through `@opencode/client`, `@opencode/schema`, `@opencode/util`, and TUI-local/shared UI modules that satisfy the same boundary.
- Fullscreen-only modules that would pull excluded surfaces or server internals into the inline bundle MUST NOT be imported by inline. Shared pure logic (config resolution, theme resolution, model preferences, prompt history parsing, form validation, layout/formatting helpers) SHOULD be extracted into modules usable by both frontends without crossing the boundary.

### 4.2 Runtime layers

```text
CLI host (args, server connection, config service, paths, terminal, signals)
  -> Runtime / session manager
       active session, target resolution, event subscription, hydration/replay,
       catalogs, prompt queue, permissions/forms, subagents, reconnect
  -> Inline state and services
       reactive config/settings, themes, keymap/command registry, preferences,
       history/stash, editor context, clipboard, attention, program status
  -> Presentation
       surface stack, footer views, scrollback writer/surface, history renderer,
       overlays, responsive layout, notices/toasts
  -> OpenTUI split-footer renderer
```

### 4.3 Session and event model

- Only the active session has a live client event subscription. Inactive sessions MUST NOT be subscribed to for UI status or attention.
- Closing a session stream (for switching, replay, or shutdown) MUST NOT call `session.interrupt` or cancel server-side work. Server turns, queued prompts, subagents, and pending requests continue.
- Hydration MUST atomically load enough state to render the session:
  - session metadata, title, parent/root relationship, location, project, model/agent/variant;
  - messages/history required by the configured scrollback mode;
  - pending permissions, forms, and global (`sessionID: "global"`) forms;
  - queued prompts/inbox state;
  - active subagents and their detail state;
  - goal/usage/MCP data needed by status/surfaces.
- Live events MUST be applied in order with the same dedupe/idempotence rules as the fullscreen/Mini transports. Reconnect MUST rehydrate and reconcile state rather than duplicating rows or losing pending blockers.
- All directory-scoped server control events MUST be handled for the active location:
  - `tui.command.execute` → dispatch the command through the inline command registry.
  - `tui.toast.show` → inline notice/toast with title/message/variant/duration.
  - `tui.session.select` → switch to the requested session using §7.2.
  - `tui.prompt.append` → insert text into the active prompt when the event’s directory matches (and the prompt is editable); otherwise ignore safely.
- `session.deleted` for the active session MUST detach cleanly with a notice and present a fresh session context or a safe fallback. `session.moved`, `worktree.updated`, `mcp.status.changed`, `server.connected`, and relevant session events MUST refresh the corresponding inline state/surfaces.

### 4.4 Host interface additions

`MiniHost` (extended as needed) MUST expose:

- terminal stdin/stdout, platform, controlling-terminal acquisition, and signal subscriptions (`SIGINT`, `SIGUSR2`);
- app metadata (`version`, `channel`, release highlights where applicable);
- profile paths (`home`, `state`, `log`, temp directory/current working directory for exports);
- config `get`, `update`, and config path/watch capability;
- server `endpoint`, `reconnect`, and managed-service `restart` (when a managed service exists);
- editor `open` and local text-file reading;
- session environment propagation (`Env.session()` / `session.environment`) when targeting or creating a session;
- clipboard read/write;
- terminal suspend/resume capability;
- preferences/persistence repositories (model favorites/recent/variant, prompt history/stash, directory recents, onboarding/sidebar state, selection/memory state);
- optional diagnostics trace/timing hooks.

### 4.5 Configuration and reactive state

- Inline MUST load the resolved config and subscribe to config updates (both in-process `/settings` updates and external file changes) rather than capturing presentation settings once at boot.
- Config updates from inline settings MUST persist through the config service (`config.update`) and re-apply live to all affected surfaces, transcripts, themes, title, attention, and commands without restarting unless a field explicitly requires restart.
- Configuration values that affect transcript rendering must also drive replay/re-render behavior (§12.2).

---

## 5. Rendering model

### 5.1 Split-footer invariants

- The inline renderer MUST use `screenMode: "split-footer"` with captured stdout, disabled console-on-error, no mouse capture, and no clear-on-shutdown. It MUST NEVER enter the alternate screen (`\x1b[?1049h` or equivalent).
- Transcript rows are appended above the footer. The active streaming entry MAY be retained/updated until its block/entry completes; once committed to scrollback, rows are immutable except through the explicit inline-managed replay path.
- The footer is the only mutable region. While a surface is open, the prompt MAY be hidden, suspended, or reduced to a status/hint row; its draft and cursor MUST be preserved.
- Before appending non-streaming output or opening a blocking surface, pending stream commits MUST be flushed/ordered so output never arrives underneath or after an overlay out of order.
- Existing split-footer replay (`resetSplitFooterForReplay` and equivalent renderer APIs) MUST be used to re-render inline-managed history on resize, replay, theme/transcript-setting changes, and session switch. It MUST preserve terminal scrollback from before the TUI launched. Only an explicit user clear may clear the visible display, and `/clear` (session clear) is distinct from `app.clear` (screen clear).

### 5.2 Footer sizing and responsive layout

- The footer height MUST adapt to the active surface, prompt height, wrapped input, and visible hints. Any surface MAY expand up to the available terminal height (minus a safe final row) and scroll internally.
- Layouts MUST work at narrow widths and short heights, including compact modes for permissions, forms, prompts, and list surfaces. Actions/hints MUST remain reachable through keyboard even when visually condensed.
- Resizing MUST reflow the footer and surface immediately. If replay is enabled, inline-managed transcript rows MUST re-render for the new width without duplicating rows or losing pending/active streaming content.
- Lists and documents MUST support scrolling with configured keys and internal scrollbars only where they fit the inline style. Terminal-native scrollback remains the primary transcript scroller.

### 5.3 Input routing and keyboard model

- The inline TUI is keyboard-first. `useMouse: false` is fixed in inline mode; `mouse` config has no effect.
- Keybinding resolution uses the existing TUI keymap/config (`keybinds`, `leader.timeout`) and MUST honor user overrides for every exposed command/action.
- Priority order for input:
  1. blocking permission/form surface;
  2. confirmation/input dialog or overlay that owns the keyboard;
  3. active list/document/diff/history/terminal surface;
  4. prompt composer;
  5. global/leader command bindings.
- Escape/back MUST close or unwind one surface level at a time. Destructive actions (delete session, remove worktree, exit with running work) require confirmation or double-press as in the fullscreen/Mini equivalents.
- Surface actions MUST show shortened configured bindings in footer hints when space permits and remain discoverable through the command palette and `/help`.

### 5.4 Themes

- Inline MUST support the full theme engine: the default monochrome theme (`ocgnull`), built-in alternate themes, custom discovered themes, system theme, and terminal/OS dark/light detection and live updates (Mode 2031 / OSC 997 / OS appearance / palette fallback where available).
- `/themes` and theme settings MUST provide searchable selection with live preview. Moving through themes previews the theme; cancel restores the original theme; selection persists through `config.update`. Theme mode switching and lock/unlock commands MUST behave like fullscreen.
- Theme changes MUST re-render inline-managed transcript rows via replay using the new theme, without emitting global palette OSC sequences that recolor prior shell scrollback.
- **Monochrome theme requirements:** when the default monochrome theme is active, every rendered inline cell/row MUST use explicit 24-bit grayscale RGB (no ANSI palette indices or terminal-default background leaks). Child-tool ANSI SGR output MUST be sanitized/remapped onto the neutral grayscale ladder before rendering. The same requirements apply to overlays, diffs, syntax highlighting, status glyphs, and error output. Light/dark appearance changes MUST re-render immediately.
- Alternate themes MUST retain their own colors and controls; switching back to monochrome MUST re-engage all monochrome behavior.
- Inline MUST NOT emit global OSC 10/11/12 color changes over the user’s terminal history. It may query terminal colors and MUST use per-cell colors for rendered output. On exit it MUST restore any terminal title/program-status state it owns.

### 5.5 Terminal title and program status

- Terminal title updates MUST honor `terminal.title` on all platforms where supported, using the active session title or the existing fallback, and MUST clear/restore on exit.
- Program status MUST mirror the active session’s state using OSC 7501 (`working` / `blocked` with kind / `idle`) and clear it on exit/teardown. It MUST include the active session title and sanitized/clipped messages per existing program-status rules. Inactive sessions MUST NOT be reported.
- Notifications (`attention.notifications`, `attention.sound`, volume, sound overrides) apply only to the active session and its active subagents/forms/permissions using the notification triggers in §14.1.

---

## 6. Inline surface system

### 6.1 Common surface contract

Every dialog, picker, confirmation, document, form, and overlay in fullscreen MUST be represented inline as a keyboard-driven surface. All surfaces share these rules:

- A surface renders a title/header, optional description, scrollable body, and footer/action hints. It MAY show a search/filter field when it has selectable rows.
- Lists support search, sections/categories, current-item markers, disabled rows with reasons, loading/empty/error views, and actions bound to configured keybindings.
- Documents (help, stats, `/btw` answer, shell output, error details, debug) are scrollable, line-wrapping, and copyable.
- Inputs support single-line and multiline text, placeholders, optional password masking, validation/error text, paste, and submit/cancel bindings.
- Confirmations and destructive actions require confirmation or double-press semantics matching their fullscreen counterparts.
- A surface MAY push a child surface and MUST restore the parent’s selection, query, and draft when it returns.
- Async surfaces MUST distinguish loading, empty, error, and success; MUST support retry where the fullscreen equivalent does; and MUST cancel/abort stale work when closed or when the active session changes.
- Closing a surface MUST return focus to the previous surface or prompt without losing its draft/cursor.
- All actions MUST be reachable without mouse input.

### 6.2 Surface catalog

| Fullscreen surface / reference | Inline equivalent |
| --- | --- |
| Session list (`dialog-session-list.tsx`) | Searchable list surface with pin, quick-slot, rename, delete, all/current-project toggle, exact-ID lookup (§7.4) |
| Open/project/worktree picker (`dialog-open.tsx`, `dialog-workspaces.tsx`, `dialog-worktree-name.tsx`, `dialog-workspace-file-changes.tsx`) | Multi-level list/input/confirmation surfaces (§7.5) |
| Model/model-free/agent/variant pickers (`dialog-model*.tsx`, `dialog-agent.tsx`, `dialog-variant.tsx`) | Searchable list/detail surfaces with actions (§11) |
| Integration/auth flows (`dialog-integration.tsx`) | Multi-step list/input/document surfaces supporting OAuth auto/code, key, external, command methods and account management (§11.2) |
| Usage (`component/usage.tsx`) | List/detail surface for Go and model limits; notices and turn-end warnings (§11.3) |
| MCP (`dialog-mcp.tsx`, `dialog-status.tsx`) | List/detail surface with connect/disconnect/retry/sign-in/error details (§11.4) |
| Skills (`dialog-skill.tsx`) | Searchable skill picker that inserts a skill part into the prompt (§8.4) |
| Stash (`dialog-stash.tsx`) | Searchable stash list with restore/delete and prompt commands (§8.3) |
| Settings (`dialog-config.tsx`, `dialog-theme-list.tsx`) | Searchable/category settings surface plus theme picker with live preview (§16) |
| Session rename (`dialog-session-rename.tsx`), worktree name, confirm/alert/prompt (`ui/dialog-{confirm,alert,prompt}.tsx`) | Input/confirmation surfaces with validation and cancel |
| Timeline (`routes/session/dialog-timeline.tsx`), find (`routes/session/find-view.tsx`), message actions (`dialog-message.tsx`), fork (`dialog-fork.tsx`) | History navigation/search surfaces and actions (§12.4–12.5) |
| Export (`ui/dialog-export-options.tsx`, `dialog-export-result.tsx`) | Options/confirmation surface and result notice (§12.5) |
| Shell output (`dialog-shell-output.tsx`) | Scrollable polling/tail output surface with copy/status (§12.6) |
| Command palette (`component/command-palette.tsx`) | Searchable list over commands, settings, and session IDs/mentions (§9) |
| Error details (`dialog-error-details.tsx`) | Scrollable error document with copy/diagnostic context |
| Debug (`dialog-debug.tsx`), help (`ui/dialog-help.tsx`), pair (`dialog-pair.tsx`), highlights (`dialog-highlights.tsx`) | Document/list surfaces (§9, §14.3) |
| Diff viewer (`feature-plugins/system/diff-viewer.tsx`) | Full-height diff overlay (§13) |
| Terminal pane (`component/terminal-pane.tsx`) | Terminal overlay surface (§15.2) |
| Sidebar (`routes/session/sidebar.tsx`) | Sidebar overlay surface (§15.1) |
| Built-in plugin pages (`/btw`, `/stats`, `/plugins`, goal) | Native inline document/list surfaces (§14) |
| Media/image preview/viewer/dialogs (`dialog-image-preview.tsx`, media viewer/PiP) | **Excluded**; never offered or rendered inline |

### 6.3 Overlay lifecycle and priority

- Surfaces form a stack. Only one surface receives keyboard input at a time.
- Blocking permissions and forms have highest priority (§10). If one arrives while another surface is open, it MUST preempt without discarding the suspended surface’s state; on resolution, the prior surface resumes when still valid.
- Opening a full-height overlay MUST NOT destroy transcript scrollback. Closing it MUST restore the prompt and repaint the footer.
- Surfaces tied to a session MUST close or become invalid when the active session changes; late async results from a previous session MUST be ignored (§7.2).
- Escape/Ctrl-C unwind behavior:
  - in a nested surface, escape closes/pops the surface or returns to the parent;
  - in the prompt, Ctrl-C clears the current draft when non-empty;
  - with an empty prompt and an idle session, the existing two-press exit behavior applies;
  - while running, the existing interrupt semantics (including two-press Esc/Ctrl-C hints where configured) apply.

### 6.4 Notices, toasts, and error reporting

- Toasts support `info`, `success`, `warning`, and `error` variants, optional title, message, duration, and optional action. They MUST be non-blocking and render above/beside the footer without corrupting prompt input.
- `tui.toast.show` events map to this system. Controller/history events such as MCP auth requirements and session failure surface through the same system when active.
- Errors from commands/API calls MUST NOT crash the renderer. Show a concise notice and, where applicable, an error-details surface with copyable diagnostic context.
- Copy actions write through the shared clipboard and confirm success/failure.

---

## 7. Session lifecycle, switching, and workspaces

### 7.1 Active session model

- The inline TUI has exactly one active session (or a fresh session context before creation). There are no session tabs and no background session UI.
- Inactive sessions MUST NOT be subscribed to for events, status, attention, or permission/form handling. Server work for an inactive session continues independently.
- The active session owns the prompt selection state (model, agent, variant), drafts, debug/status context, subagent inspector, program status, terminal overlay, and session commands.
- `/sessions` and `/open` provide session switching. There is no tab-cycle/close/reopen command, and `tabs.*` configuration is ignored inline.

### 7.2 Switching sessions

Entry points: `/sessions`, `/open`, `tui.session.select`, child/subagent navigation, and explicit commands that switch sessions (e.g., fork).

When switching from session A to session B:

1. If B is the same active session, treat as a no-op.
2. Save A’s composer draft (text, parts, mode, attachments metadata) and cursor in the per-session draft map for the current process.
3. Flush/complete any pending A output so the inline transcript is consistent, then close A’s client stream subscription. **Do not interrupt the server turn, queued prompts, or subagents.**
4. Increment the session generation token so late events, async responses, and callbacks from A cannot mutate B.
5. Resolve and hydrate B: session metadata/title, location/project, messages/history, pending permissions/forms/global forms, queued prompts, subagent state, selected model/agent/variant (falling back to current/default defaults), and location catalogs (providers, models, agents, commands, skills, references, MCP).
6. Render a visible session boundary/header (title and/or session ID; resume hint when splash is enabled), then render B’s history according to the inline history settings (§12.2–12.3). Previously emitted terminal scrollback from A remains in terminal history; it is not erased or rewritten.
7. Restore B’s draft (or empty prompt for a new/fresh context), update footer/status, terminal title, and OSC 7501 status.

Failure rules:

- If hydrating B fails, do not leave the UI half-switched. Show an error notice, keep A active if it has not been released, or reconnect/resubscribe A and hydrate it if the previous stream was already closed.
- Deleted/missing target sessions show an error and leave the current session active when possible.
- Pending permissions/forms for A remain pending on the server; switching neither answers nor cancels them and suppresses no server state. They reappear when A is reactivated.
- Switching away does not emit notifications for A afterward; no inactive-session attention is tracked.

### 7.3 New, clear, and session lifecycle commands

- **`/new` (`session.new`):** Save the active draft, detach the active session without interrupting it, and open a fresh session context at the location selected by `session.new_location` (`launch` or `inherit` current session location, matching fullscreen). Carry the current agent, model, and variant. No history is shown until a session exists. The server session is created lazily on first submission; if a new session ID was reserved by `--session`, use that ID.
- **`/clear` (`session.clear`):** Equivalent to fullscreen closing the current session view and opening a fresh context: detach the active session (server session is not deleted), save/clear the composer as above, and open a fresh session context using the same location/model/agent rules as `/new`. It MUST NOT clear terminal scrollback; screen clearing is `app.clear` / Ctrl-L.
- **`/rename [title]`:** If an argument is present, update the session title immediately; otherwise open a prefilled input surface. Persist through `session.update`, refresh the list/title/titlebar, and report failures.
- **Delete (session list action):** Two-step confirmation before `session.remove`. Deleting the active session detaches it and opens a fresh session context. Deleting another session refreshes the list.
- **`/compact`:** Run `session.compact` with the current model/variant selection, show the existing compaction progress/summary/error semantics, and do not block the prompt while compacting beyond normal server interaction.
- **`/undo`:** Find the last non-empty user message before any active revert, interrupt/wait for the session as fullscreen does, stage `session.revert.stage`, restore the prompt/message content into the composer, and re-render history excluding reverted content under current settings. Pending-delivery undo follows the fullscreen pending-queue undo behavior when the message is still in the local inbox.
- **`/redo`:** When a revert exists, call `session.revert.clear`, clear restored prompt state, and re-render history including the restored messages.
- **`/background`:** Invoke `session.background` for blocking tools and report success/failure.
- **Interrupt:** Interrupt the active turn using existing interrupt semantics; do not delete queued prompts unless the server does so.
- **`/fork`:** Open a selection surface listing “Full session” plus user messages (newest first, with timestamp). Fork with `before: messageID` or full `session.fork`, restore the selected user prompt/attachments into the new session’s composer when forking from a message, switch to the new session, and confirm with a notice.
- **`/copy` and session copy actions:** Copy last assistant text, session ID, and transcript to the clipboard with success/failure notices (§12.5).
- **`/export`:** Full export-options parity: Markdown or JSON, destination current project or temp directory, include thinking/tools for Markdown, sanitize sensitive data for JSON, copy to clipboard or write file; show result path and confirmations (§12.5).

### 7.4 Session list and open flows

- `/sessions` (`/resume`, `/continue`) opens a searchable list:
  - default scope: sessions for the current location/project; Ctrl-A toggles all projects;
  - typing matches title and session ID; exact session ID matches are resolved through `session.get` even if absent from the initial page;
  - archived sessions and child sessions are excluded/handled like fullscreen (exact child/session ID may still resolve);
  - pinned sessions appear in a Pinned section first; pinned sessions occupy quick-switch slots 1–9; quick-switch commands switch sessions when a slot exists;
  - row state shows available status/current markers; inactive live attention is NOT tracked;
  - actions: select/switch, pin/unpin, rename, delete (double-confirm).
- `/open` (`/projects`, `/project`) opens recent sessions and projects:
  - search recent sessions by title/ID/directory and projects by name/directory;
  - choosing a session switches to it;
  - choosing a project opens its worktrees view (root + worktrees, current marker, search); choosing a worktree/directory opens a fresh session context at that location;
  - worktree view supports create new worktree (name/generate), refresh, open, and project/worktree events update the list;
  - loading/empty/error states and retry match fullscreen.
- Selecting an ordinary directory via `/cd` or `/open` also updates directory recents used by working-directory completion.

### 7.5 Working directory, worktrees, and session moves

- **`/cd [directory]`**:
  - expands `~` and resolves relative paths against the active session/pending location;
  - with no active session (fresh context), validates via `location.get`, updates the pending new-session location and catalogs, and does not create a session;
  - with an active session, calls `session.move({ sessionID, directory })`, updates location/catalogs, updates directory recents, and preserves the session;
  - validates missing/non-directory paths and reports errors without changing location.
- **`/worktrees` (`session.move`):**
  - lists the current project’s root and worktrees with branch/current markers;
  - supports create worktree (name prompt/generation), refresh on `worktree.updated`, delete worktree with double confirmation;
  - deleting a dirty worktree MUST check VCS status and require confirmation showing changed file names/additions/deletions; force removal only after confirmation;
  - supports moving the active session to a selected worktree (`session.move`) or choosing a worktree destination for a fresh session;
  - errors are reported without losing the list.

### 7.6 Subagents and parent/child navigation

- The active session’s subagent surface lists descendant sessions (agent, title, status, job activity, current marker) and supports filtering active/inactive as fullscreen does.
- Selecting a subagent shows its transcript/detail, pending permissions/forms, and job state; actions inside the detail include interrupt/cancel where applicable.
- Permission/form blockers from descendant sessions MUST be handled as part of the active session’s blocker queue (§10).
- A subagent MAY be opened as the active session (using §7.2 switching) and the parent session is reachable via parent navigation; navigating back follows the same switch/resync rules.
- The prompt footer/status MUST show active subagent/script/shell counts and goal status when non-zero/available (§8.7).

---

## 8. Composer and prompt

### 8.1 Input and editing

- The prompt is an editable multiline text area in the footer with full-width wrapping, visible cursor, configurable cursor style/blinking from config, input undo/redo, word movement/deletion, select-all/paste/copy, and existing prompt-clear/submit bindings.
- Input MUST preserve the existing Mini prompt capabilities and add fullscreen parity for:
  - autocomplete of `/` commands and `@` mentions (files, agents, skills, references);
  - chips/extmarks for mentions/skills/attachments with correct removal/editing/reconciliation;
  - shell mode entered with `!` (or configured command): prompt shows shell label; submit runs `session.shell`; `Esc`/backspace at position 0 exits; images/attachments rejected in shell mode; shell mode cannot be queued;
  - local commands and server custom commands with arguments; completion/applicability rules;
  - pasting text and files, compact/full large paste display (`prompt.paste`), and placeholder expansion;
  - opening the current draft in the external editor (`/editor`, `prompt.editor`), including mention placeholder realignment after editor return; failures produce a notice and preserve the draft.
- Input MUST be disabled or redirected appropriately when a blocking permission/form/surface owns input; drafts MUST never be submitted while a modal surface is active.

### 8.2 Queued prompts and turn control

- While the active turn is running, submission follows fullscreen queue/steer semantics:
  - submit queues or steers according to the command/mode/default delivery;
  - queued/pending prompts are loaded from and reconciled with the server inbox, including prompts created elsewhere;
  - the queued-prompt surface lists pending prompts with delivery state (`queued`/`steering`) and supports steer/move-to-queue/cancel/delete, plus undo of a queued prompt into the composer;
  - queued prompts are not lost on session switch; they remain server-side and are rehydrated on return;
  - prompts that cannot be queued (shell mode, editor context, etc.) show the existing warning and do not corrupt the queue;
  - local pending rows/inbox events are deduplicated against hydrated/live messages so prompts are not printed twice.
- Escape/Ctrl-C interrupt behavior: first press surfaces the configured interrupt/exit hint; second press within the timeout invokes interrupt/exit. When idle, exit requires confirmation semantics; while running, interrupting stops the turn as fullscreen does. Draft text is preserved/cleared according to existing Mini semantics and is never silently lost on failed submission.

### 8.3 Prompt history, drafts, and stash

- **Drafts:** The composer draft (text, parts, mode, attachment metadata, cursor) is saved per active session in memory and restored when switching back, running `/new` or `/clear`, or returning from surfaces. Submitted prompts clear the draft.
- **History:** Prompt history MUST persist per profile at `<state>/prompt-history.jsonl` using the existing parsing/deduplication rules, bounded to the same maximum entry count. History previous/next moves through entries without destroying the current draft. History entries include text, skills, agents, mentions/references, and file metadata needed to restore; they MUST NOT store raw image/video bytes (paths/local references are kept only when safely re-readable).
- **Stash:** Commands `prompt.stash`, `prompt.stash.pop`, and `prompt.stash.list` MUST be available through keybindings/command palette. Stash persists at `<state>/prompt-stash.jsonl`, stores prompt text/parts/mode, supports restore/delete via the stash surface, and pops the newest entry into the composer. Stash/history MUST NOT retain media bytes.
- **Mode preservation:** Restoring from history/stash preserves shell mode, skill parts, mentions, and attachments metadata as applicable.

### 8.4 Skills, mentions, and command insertion

- `/skills` opens a searchable list from the location-scoped skill catalog (`skill.list` with sync on demand), showing loading/error/empty/no-match states. Selecting a skill inserts/attaches a skill part in the prompt with its chip/extmark and prevents duplicate skill IDs.
- `@` autocomplete MUST include skills alongside files, agents, and references, matching by display/description/id, inserting the same skill part as `/skills`.
- Removing a skill/mention/attachment from the prompt removes it from the submitted payload and keeps extmarks/mentions consistent across edits.
- Submitted prompts include `skills` entries and skill/agent/file parts exactly as the server expects. Skill messages/tool rendering in transcripts keep existing Mini behavior.

### 8.5 Editor context

- When `prompt.editor` is enabled, inline connects to the active editor integration (WebSocket editor protocol and Zed selection integration where applicable) for the current project/location.
- It displays the active file/selection label (pending/connected/sent states) above the prompt, supports dismissing/clearing the selection (`prompt.editor_context.clear`), and sends the selected context as a hidden synthetic message immediately before the user prompt.
- Editor context MUST NOT be queued; attempting to queue it warns and keeps the prompt. Delivery failures surface an error notice.
- Changing session/location updates or clears the editor context according to the new location, and reconnect logic preserves selection state like fullscreen.

### 8.6 Attachments and media boundary

- Inline MUST accept image/video/file attachments through paste, drop, mention, CLI initial files, and restored prompt parts, and send them to the server/model in the expected file part format.
- Inline MUST NOT render image/video content, thumbnails, previews, galleries, or media viewers. Attachments are represented as text chips/metadata (filename/kind/status). `prompt.image_preview` and `session.image_preview` have no effect inline; image-view commands are absent.
- Attachments are displayed as metadata in sent messages; tool results containing image/video data render textual summaries/metadata only. Binary/media data never triggers `rich_media` behavior or PiP.
- Prompt history/stash persistence MUST NOT copy image/video bytes; prompt editor draft/media handling must keep local refs only when safe and non-media parts remain restorable.

### 8.7 Prompt status, hints, and model readiness

- The footer/status MUST expose the inline equivalents of fullscreen status, responsive to width:
  - active model label and agent/variant;
  - context usage tokens/percent and session cost (when available);
  - streaming tokens-per-second when `session.tps`/inline TPS setting is enabled;
  - turn summary per `mini.turn_summary`;
  - busy counts for subagents, scripts, and shells (when non-zero) with access to their surfaces;
  - goal status indicator/label when a goal exists;
  - queued-prompt count/state, running/idle/reconnecting/blocked status, notices, interrupt/exit hints;
  - shortcut hints when `prompt.hints` is enabled, including model/agent/palette/command hints as space permits.
- If no provider/integration is connected, submitting a prompt MUST show a warning notice and open the integrations surface when appropriate, preserving the draft. If the selected model is unavailable, inline MUST surface a model warning and route the user to model selection rather than failing silently.
- Footer/status MUST re-render after session switch, model/agent/variant change, turn events, config changes, reconnect, and surface close.

---

## 9. Commands, slash input, palette, and control events

### 9.1 Unified command registry

- Inline MUST maintain one command registry describing every available command: id, title, description, group/category, slash name/aliases/arguments, keybinding bindings, palette visibility, suggested predicate, enabled predicate, and handler.
- The registry drives:
  - `/` autocomplete in the prompt;
  - Ctrl-P command palette;
  - `/help` and footer hints;
  - keybinding dispatch;
  - `tui.command.execute` server control events.
- Command availability MUST be context-aware (active session vs fresh context, running vs idle, revert present, connected provider, server capabilities, experiment flags). Disabled commands MUST not execute and should explain why when invoked.
- Slash commands with arguments MUST parse arguments according to fullscreen behavior (e.g. `/cd`, `/rename`, `/btw`, `/goal` via server command catalog). Server custom commands with arguments remain supported.
- The full command surface is defined in Appendix A. Excluded tab/media commands MUST NOT be registered inline.

### 9.2 Command palette

- Ctrl-P (`command.palette.show`) opens the inline palette surface. Inline palette parity includes:
  - suggested and all available commands with titles, descriptions, groups, and configured keybindings;
  - settings entries grouped as `Settings · <category>`, opening the corresponding inline setting;
  - session lookup: typing a session ID or session mention parses/resolves the session and offers a Session entry with title/project/archived marker; selecting it switches to that session;
  - search/filter, loading state while resolving an exact session, no-match behavior, and close on selection/cancel.
- Running a command from the palette MUST behave identically to invoking it by slash/keybinding.

### 9.3 Autocomplete and prompt-local commands

- Slash autocomplete MUST combine:
  - local inline commands and aliases (including `/editor`, `/settings`, `/model(s)`, `/agent(s)`, `/variant(s)`, `/thinking`, `/effort`, `/new`, `/compact`, `/exit`, `/quit`, `/q`, and all commands in Appendix A);
  - server-provided commands from the location command catalog (including custom commands and `/goal`), preserving their descriptions and argument hints;
  - disabled/excluded commands filtered out.
- `@` autocomplete MUST combine files (location-scoped search), agents, skills, and references with fuzzy matching, display/description, and selection actions.
- Autocomplete MUST keep the draft caret/selection correct when pickers/commands open and close (preserve existing Mini behavior and tests).

### 9.4 Keybindings and help

- Inline MUST honor user keybinding overrides for all registered commands/actions. Defaults should match fullscreen where the action exists; fullscreen-only actions (tabs, media, side panes, mouse) are omitted.
- Actions needing surface-local bindings (dialog select/prompt, form navigation, editor/integration/worktree/MCP actions, diff keys, shell output, stash, queued prompts) MUST use the existing configured action IDs where defined, so custom bindings carry over.
- `/help` opens a help surface explaining the command palette, keybindings, and close controls; Enter/Escape closes it. `/debug` and `/status` provide diagnostic/status surfaces per §14.3 and §11.4.

### 9.5 Server control events

- `tui.command.execute`: dispatch the named command in the active location via the command registry; unknown/disabled commands produce a safe notice/no-op.
- `tui.toast.show`: show the inline toast with the event’s title/message/variant/duration.
- `tui.session.select`: switch to the target session through §7.2 (same directory scoping as fullscreen).
- `tui.prompt.append`: append text to the active prompt when the directory matches and the prompt is editable, without dropping the existing draft.
- Events from a different directory than the active location MUST be ignored, matching fullscreen scoping. Events arriving while a surface owns input MUST be applied to state/toast without corrupting the surface.

---

## 10. Permissions and forms

### 10.1 Permission prompts

- Permission requests for the active session and its descendants MUST render inline as a blocking surface with:
  - title/tool summary, requested action/command/path, relevant diff/patch/text preview (text only; no image rendering), scrollable detail for long or narrow layouts;
  - all permission decisions supplied by the request (approve once, approve always/save patterns when available, reject, and reject with explanation/feedback entry);
  - busy/submitting state preventing double replies; reply/cancel failures show a notice and restore the prompt for retry;
  - keyboard navigation/selection and configured action bindings.
- Permission requests from descendant sessions participate in the active session’s blocker queue. Hydrated and live requests MUST be deduplicated so a request appears and is answered once.
- Blocking permissions preempt any other surface. The suspended surface and prompt draft MUST be restored after resolution.
- The fullscreen-only “toggle permission fullscreen” affordance has no inline equivalent; long permission content scrolls in the permission surface instead.

### 10.2 Autoaccept permissions

- Effective permission mode is `autoaccept` when any of `--auto`, `--yolo`, or `--dangerously-skip-permissions` was passed, or when `config.session.permissions` is `autoaccept`. Config changes MUST update the mode live when no CLI override is active.
- In `autoaccept` mode:
  - requests with `metadata.required === true` MUST still prompt;
  - every other request MUST be answered automatically with decision `once`;
  - replies are deduplicated per request ID, with failed replies removing the dedupe mark and surfacing an error so they can retry;
  - autoaccept applies to hydrated and live requests (including descendant requests) for the active session;
  - autoaccept does not apply to forms.
- Requests handled automatically MUST not flicker the permission surface. Required requests MUST still preempt other surfaces normally.

### 10.3 Forms

- Inline MUST support every schema field type (`Form.Fields`), including:
  - string: plain text, option dropdowns, custom “type your own answer” entries, placeholders, defaults, hidden fields, min/max length, pattern validation, and `email`, `uri`, `date`, and `date-time` formats;
  - number/integer: defaults, min/max bounds, integer enforcement;
  - boolean: yes/no selection;
  - multiselect: min/max selections, custom options, defaults;
  - external: open URL/finish-acknowledgement requirement.
- Validation MUST match `packages/tui/src/util/form.ts` messages/semantics: required checks, length/pattern/format, numeric bounds/integrality, option membership, min/max selections, and custom-value support. Invalid regular expressions MUST produce a validation error, not crash.
- External fields MUST require the user to open the link and acknowledge completion before submission. Hidden fields use defaults unless an answer is supplied.
- Form metadata messages, field titles/descriptions, single-field fast paths, multi-field navigation, edit/selection state, and submit/cancel bindings MUST be preserved from fullscreen behavior.
- Replies contain only fields active at submission time with defined answers; cancelled/stale forms are cleared; server reply/cancel errors show a notice and leave the form usable for retry.

### 10.4 Conditional fields

- Fields with `when` MUST be evaluated according to `packages/schema/src/form.ts`:
  - all conditions are ANDed;
  - `eq` on a multiselect means the selection includes the value; `neq` means it does not;
  - an unanswered referenced field makes the condition false;
  - keys may only reference earlier fields as guaranteed by the schema.
- Inactive fields MUST be hidden, not required, not answerable, and omitted from the submitted answer. Changing an earlier answer MUST recalculate active fields, focus/navigation indices, and validation immediately.
- Form drafts MUST survive preemption by a permission or another higher-priority surface and resume intact. `formUnsupported` must no longer reject conditional (`when`) or pattern-constrained valid fields.

---

## 11. Models, providers, usage, and MCP

### 11.1 Models, agents, and variants

- **Model picker (`/models`, `model.list`):**
  - when no provider/integration is connected, surface available free models when present (with their own detail/price behavior) and provide a connect-provider action;
  - when connected, show searchable models grouped by provider (with a free-model group where fullscreen provides one), excluding deprecated models, with current marker, model detail/pricing, favorite markers, and recent/favorite ordering;
  - actions: connect integration, toggle favorite (`model.dialog.favorite` / Ctrl-F), open usage (`model.dialog.usage` / Ctrl-U), and connect provider (`model.dialog.provider` / Ctrl-A);
  - selecting a model updates the current selection, records it as recent, and opens the variant surface when variants exist (or closes if none/current variant remains valid), matching fullscreen.
  - Model cycling commands (`model.cycle_recent`, reverse, favorite, favorite reverse) switch selections and show the existing warning when no favorites exist.
  - `--model provider/model[#variant]` and session default model resolution follow §3.4; selecting an unavailable model or sending with an unavailable selection warns and offers model selection.
- **Agents (`/agents`, `agent.list`):** searchable agent list with descriptions/current marker; agent cycle/reverse commands; `--agent` override; selection carries to new sessions as fullscreen does.
- **Variants (`/variants` with aliases `/thinking`, `/effort`):** Default plus named variants; selection persists per model via the existing model preference repository; variant cycle command; variant picker after model selection.
- **Preference persistence:** favorites, recent models (bounded list), and variant choices persist in `<state>/model.json` with watcher/compatibility behavior matching `model-preference.ts`. Session/model/agent/variant choices persist/resume consistently with fullscreen local state.

### 11.2 Integrations and onboarding

- `/connect` (`/login`, `/auth`, `provider.connect`) opens the integration list with status/connection summary and env-only indicators. Selecting an integration MUST support:
  - connected account management: add account, rename account, remove/delete account with confirmation; shared-identity sign-out warning/result when applicable;
  - connection methods from the server: API key forms, OAuth (automatic browser flow or authorization-code flow), external URL/form method, and command method;
  - OAuth/external/command views: instructions, authorization URL/code extraction, open URL (via OS opener) and copy link/code actions, live command output, polling, pending state, cancellation, expiry/error handling;
  - key forms: form fields with secret/password masking for credential inputs; submit/error states;
  - successful connection callback opens model selection (or selects the recommended model when available), including returning to the MCP sign-in flow when initiated from an auth-gated MCP server.
- Integration/account operations MUST NOT print credentials or tokens to output, logs, history, or stash.
- When no provider is connected, sending a prompt shows the “Connect an integration to send prompts” warning and opens the integrations surface (or offers the connect action); the prompt draft is preserved.
- The sidebar overlay includes the getting-started/connect card when onboarding is not dismissed and no provider is connected; dismissal persists in profile storage.

### 11.3 Usage limits

- `/usage` opens a list/detail surface showing:
  - Go plan windows (where reported) and model limits with remaining budget/usage, reset times, and per-model detail;
  - empty states (“no limits”, “no usage data”), loading/error states, and reload/refresh;
  - the same workspace/model limit scopes and formatting as fullscreen.
- Inline MUST also preserve usage behavior during turns:
  - load/reload limits when limits data exists and the active session’s turn ends;
  - warn once per model while running when nearing a limit (with Switch model / View usage actions) and when a limit is reached;
  - render provider usage/limit/error notices in the transcript or surface, including reset time and recovery actions (switch model, `/models`, `/usage`, free/Go upsell guidance where shipped) for free-limit, model-budget, workspace-budget, credits/402, and Go limit/access errors.
- Limit warnings/notices apply only to the active session.

### 11.4 MCP

- `/mcps` (`mcp.list`) lists configured MCP servers with status (`connected`, `pending`, `failed`, `needs_auth`, `disabled`) and action/error details:
  - Enter/primary action connects, disconnects, retries, or starts integration sign-in depending on status;
  - pending operations show spinner/disabled state; errors surface through error details with configuration context;
  - `mcp.status.changed` events refresh the list; an active-session MCP auth requirement shows a notice/toast and can open the flow;
  - auth-gated servers with `integrationID` invoke the integration flow and return to MCP status use.
- `/status` displays MCP server status summary (connected/failed/needs-auth/disabled/error strings) matching fullscreen.
- Server capability/inventory and commands/tools from server-side plugins continue to function through the normal server APIs.

---

## 12. Transcript and historical transcripts

### 12.1 Transcript content

- Inline MUST render the same transcript entry classes as fullscreen:
  - user prompts, attachments as metadata, skill/agent/file mentions;
  - assistant Markdown text, reasoning/thinking blocks, turn summaries;
  - tool calls/results with existing Mini tool normalization and fullscreen-equivalent summaries for shell, command execution, read/write/patch/edit, search/glob/grep, web/task/question/todo, codemode/job, subagent, and MCP tools;
  - system notices, errors/retries, usage-limit notices, compaction summaries/errors, revert/background indicators;
  - subagent cards/blocks and shell rows.
- Markdown rendering supports code highlighting, tables, links, and native text/Unicode rendering for Mermaid and LaTeX (with graceful fallback when a diagram/expression cannot render). User/server/tool text MUST be rendered through the renderer or sanitized so untrusted raw ANSI/OSC control sequences cannot corrupt the terminal.
- Image/video content is never rendered; image-bearing tool results, user attachments, and image diffs render metadata/text only (§12.8).
- Streaming MUST keep the existing incremental behavior: coalesced progress updates in the active retained entry, finalization on completion, correct ordering with notices/surfaces, and no duplicated rows after reconnect/replay.

### 12.2 Settings-driven historical rendering

Historical transcript presentation MUST follow the user's inline settings, not a hard-coded fixed view:

| Setting | Inline behavior |
| --- | --- |
| `mini.scrollback` | `windowed` (default; newest `mini.replay_limit`, default 200) or `full` (entire available session history loaded through pagination). |
| `mini.replay` | Whether history is rendered on resume, session switch/open, and resize. `false` renders live output only until an explicit history/replay action. |
| `mini.replay_limit` | Positive message window used when `mini.scrollback` is `windowed`. |
| `mini.thinking` | `show` or `hide` reasoning blocks. |
| `mini.tools` | `show` (full tool entries), `collapsed` (compact one-line/group summaries, expandable), or `hide` (omit tool entries and the assistant text immediately preceding them, matching existing Mini semantics). |
| `mini.shell_output` | `show` or `hide` raw shell output within visible shell/tool entries. |
| `mini.turn_summary` | `show` or `hide` per-turn summary. |
| `mini.grouping` | `auto` groups exploration/instruction runs; `none` renders entries separately. |
| `mini.markdown` | `rendered` or `source`; if unset, fall back to existing `session.markdown` and then `rendered`. |
| `mini.tps` | Boolean; if unset, fall back to existing `session.tps`; shows streaming tokens/sec in status. |
| `mini.verbosity` UI preset | Existing quiet/default/everything/custom presets over thinking/tools/shell_output/turn_summary/footer; explicit per-knob settings show as Custom. |
| Shared status/theme settings | `theme.*`, `session.tps`, etc. affect transcript/status/theme as specified here. |

- **Existing history must follow settings changes.** When an inline transcript setting above or theme changes, the active historical transcript MUST be re-rendered with the new presentation when `mini.replay` is enabled (using the split-footer replay path, preserving terminal scrollback from before launch and avoiding duplicate rows). If `mini.replay` is disabled, the change applies to subsequent output and to any history surface opened, and the history surface/replay action uses current settings. CLI `--replay`/`--no-replay` override `mini.replay` for the invocation; `--replay-limit N` overrides the window size and selects windowed mode for that run.
- Toggling `mini.tools` between `show`/`collapsed`/`hide`, changing verbosity/grouping, showing/hiding thinking or shell output, or switching full/windowed history MUST update already-rendered inline history on next replay/re-render; the user MUST NOT have to restart the process or start a new session.
- Per-session expansion overrides (expanded/collapsed groups/tool entries) MUST be kept in memory for the process and applied to history renders and the history surface. Expansion/collapse commands update this state and replay/re-render the transcript with current settings.
- `mini.splash` controls session detail/replay header and the exit resume command display. `mini.mono` controls monochrome ASCII mode as in existing Mini.

### 12.3 History loading and limits

- Message history comes from server pagination (`message.list` with cursor/order as appropriate), in chronological order.
- Full scrollback mode MUST fetch all available pages (with loading progress if slow) and render according to settings. Windowed mode fetches the newest `replay_limit` messages (default 200).
- When older messages exist in windowed mode, inline MUST expose an explicit action/surface to load older history (e.g., command palette/history load older) and show a loading/error state; loading MUST merge pages without duplicates.
- Replay on resize MUST re-render the inline-managed transcript using the current settings and local unsent/streaming rows without duplication. Reconnect/switch replays reconcile with server state and ignore stale pages from previous sessions.
- History pagination MUST NOT drop tool results or messages needed for accurate message actions/revert/fork boundaries.

### 12.4 Timeline, find, navigation, and history surface

- Inline MUST provide a history surface for fullscreen-equivalent transcript navigation. It renders the active session using the same presentation settings (§12.2) and supports scrolling, expandable groups, message selection, copy, and actions.
- **`/timeline`:** lists messages in chronological order (message text/role/time; user messages and relevant assistant/compaction entries) with search; selecting an entry jumps the history surface to the target message, ensuring earlier pages are loaded and the target is highlighted/marked.
- **`/find`:** available when the `session-find` experiment/flag is enabled, matching fullscreen. It searches the active session’s loaded/all pages for the query, reports match count and current match, supports next/previous match navigation and highlighting in the history surface, loads older pages as needed, handles empty/no-match/cancel, and closes back to prompt (`Esc`).
- Message navigation commands (first/last message, next/previous message, next/previous user message, page/half-page movement where applicable) operate on the history surface and scrollback context; terminal-native scrolling remains available when no overlay is open.
- Jumping to the latest message/latest user message MUST bring the latest content into view; `/timeline` and `/find` MUST return to the prompt cleanly without leaving a stale overlay or lost draft.
- History surface closing/navigating away MUST NOT mutate server data or interrupt the active turn.

### 12.5 Message actions, revert, copy, and export

- Message actions surface MUST offer, where applicable: Jump to message, Revert (undo messages and file changes), Copy message text, and Fork from message.
- `/undo` and `/redo` implement stage-clear/restore semantics per §7.3 and re-render history according to current settings; revert state is visible in the transcript/status. Pending inbox undo follows fullscreen behavior.
- **`/copy` (`messages.copy`):** copies the last assistant message text (or completed compaction summary when appropriate); errors for no assistant message/no text; success/failure notice.
- Additional session actions: Copy session ID, Copy session transcript (uses the server export API and no sanitization by default, matching fullscreen), and `/export` options:
  - format `markdown` or `json`;
  - destination `project` (current working directory) or `temp` directory;
  - Markdown: include thinking and tools toggles;
  - JSON: sanitize sensitive data toggle;
  - action copy to clipboard or write file; success result surface with path; failures reported without losing options.
- Copied/exported transcript content MUST exclude media binary payloads inline (metadata/placeholders as appropriate) and MUST NOT contain TUI-private state or secrets from settings.

### 12.6 Shells, scripts, and subagents

- Shell messages/tool rows render shell command/output/status (exit, timeout, killed, interrupted) with configured `mini.shell_output` visibility and expandable output. The shell output surface supports polling while running, tail/older page loading, status, and copy command/output.
- Running shells surface: lists active shells for the active session (command preview, status), actions view output and kill/remove (`shell.remove`); no composer tab strip.
- Scripts surface: lists active codemode jobs for the active session with labels/elapsed time and cancel action (`job.cancel`); no composer tab strip.
- Subagents surface: parent/child navigation, active/inactive filter, details, interrupt/cancel jobs as §7.6; subagent transcript blocks render inline as they arrive.

### 12.7 Failures and notices

- Tool errors, provider retries/errors, free/Go/usage limit failures, interrupted turns, compaction failures, background-result notices, and unknown errors MUST render as transcript entries/notices with the same user-visible information as fullscreen.
- Stream/reconnect failures MUST preserve already rendered rows, show a reconnecting notice/status, retry/resubscribe, and reconcile without duplicating messages. A failed operation MUST not leave the prompt wedged or drop queued input.

### 12.8 Media boundary in transcripts

- No image/video tags, thumbnails, previews, inline video, media viewer, PiP, or galleries may be rendered inline.
- User messages with image/video attachments show metadata (e.g., filename/type/count) but send the real content payload to the server. Tool results with media show textual metadata/summaries and remain copyable as text.
- `rich_media`, `session.image_preview`, and `prompt.image_preview` have no inline effect and `session.media.view`/image preview commands are absent.

---

## 13. Diff viewer

- `/diff` opens the full diff viewer as a full-height inline overlay. It works within an active session or as a fresh/history context:
  - diff sources: Branch (`branch` — branch plus local changes; default), Committed (`committed`), Uncommitted (`working`), and Last turn (`turn`, available in a session and falling back to branch outside one);
  - base branch resolution and picker (local + remote branches with search/limit, loading/error/empty states), with committed comparison unavailable messaging when base metadata is missing;
  - file tree toggle (`diffs.tree`), single-patch view (`diffs.single`), split/unified/auto layout (`diffs.view`), word wrapping (`diffs.wrap`), and initial source (`diffs.source`);
  - scrolling by line/half/page/start/end, next/previous hunk, next/previous file, review mark toggle per file, reviewed count, and file selection;
  - loading, refresh on relevant changes, empty/no-files, and error/retry states; close on Escape/configured keybinding returning to prompt.
- Keyboard controls MUST expose every fullscreen diff action (close, scroll, hunk/file navigation, reviewed toggle, tree/single/source/view toggles, help/shortcuts surface). The mouse-only right-click file menu is replaced by keyboard actions.
- Reviewed-file state and chosen base branch follow fullscreen memory behavior for the viewer/session. `diffs.fullscreen` has no inline effect; the viewer already occupies the available inline height and MUST NOT enter the alternate screen.
- Image diff files MUST render text metadata only (filename/status/change counts and a textual “image preview unavailable inline” state), including committed/deleted image notes; no image decoding, display, or image preview dialog is used.
- Diff content uses the active theme, including monochrome grayscale behavior and child-tool ANSI sanitization; it MUST NOT paint OSC backgrounds over prior terminal scrollback.

---

## 14. Built-in features and external plugin boundary

### 14.1 Native built-in features

All fullscreen built-in feature-plugin behavior is implemented natively in inline (no external plugin runtime required):

| Built-in | Inline behavior |
| --- | --- |
| Home/status footer | MCP connected/failed indicator with `/mcps` action, server plugin failure indicator with `/plugins` action, version display, and status items where width permits (integrated into footer/status surfaces). |
| Prompt footer | Busy counts (subagents/scripts/shells), goal indicator, context/cost, and shortcut hints (§8.7). |
| `/btw` | `session.aside` / `/btw [question]` prompts for a question if omitted, calls `session.generate` with side-question instructions and no tool loop, shows pending indicator, displays Markdown answer in a scrollable overlay with copy and close, reports errors, and does not add conversation messages. |
| Goal | Server `/goal` command support; goal status fetched when the active session/location changes or server reconnects and updated from goal change events; prompt/status shows goal label (`goal`, `goal paused`, `goal met`); selecting opens an overlay with objective/status/reason and pause/resume/clear actions matching fullscreen, with error notices. Servers without the goal plugin show no goal status and surface command errors gracefully. |
| Sidebar overlay | Session title, context usage/cost, todo list (collapsible, remaining count), MCP summary, usage-limit indicator, getting-started/connect card, location:branch, working-directory action (move/open), and sidebar status/footer information. No external plugin slots. |
| Notifications | Active-session attention triggers: form created → “Input needs response” (question sound); permission asked → “Permission needs input” (permission sound); execution succeeded → “Session done” / subagent-done (not while errored or while direct child sessions still run); execution interrupted → done; execution failed → error sound + notification + Session failed toast except usage-limit error types; dedupe by event/request IDs. Subagents suppress system notifications but keep sounds; config `attention.*` controls enablement/volume/sound overrides. |
| `/plugins` | Lists built-in native features and server plugin inventory/errors with available server actions; external TUI plugins are shown as unavailable inline/fullscreen-only and are not loaded, installed, or executed. |
| `/stats` | Loads session usage statistics and renders the usage-statistics poster/metrics in a scrollable inline document/overlay, with loading/error/empty handling and resize reflow. |
| `/diff` | Full diff overlay (§13). |
| Mermaid / LaTeX | Native text/Unicode Mermaid and LaTeX math rendering in Markdown content, with fallback to source/code text; no image rendering. |
| Storybook | Development-only, not part of the inline product surface. |

### 14.2 External TUI plugins

- Inline MUST NOT load or execute external TUI plugins or their package/local code, slots, routes, dialogs, panels, commands, keymaps, storage hooks, markdown renderers, or UI contributions.
- External TUI plugin declarations in config MUST be ignored gracefully for inline: no startup failure, no package resolution/install/network activity, no effect on built-in features.
- Server plugins remain active server-side; their commands, agents, tools, MCP servers, and events are surfaced through normal server APIs and inline command/status/catalog handling.
- `/plugins` inline documents this boundary: built-ins are always available; server plugin information is shown; configured external TUI plugins are fullscreen-only. Fullscreen mode continues to load/expose external TUI plugins unchanged.

### 14.3 System utility surfaces

- **`/pair` (`/web`):** Fetch server info and a one-time pairing code; show links for all server URLs plus a loopback/localhost link, expiry minutes, the loopback-only notice, and a Unicode QR code for the first link. Support copy/open link actions and loading/error/retry states with keyboard controls.
- **`/debug`:** Show app version/channel, date, OS, terminal description, active session ID, and selected model; provide a copy action and close behavior matching fullscreen.
- **`/highlights`:** When release highlights are configured, show the scrollable highlights list with title/body and close on Enter/Escape. On startup, show highlights once per applicable version using the existing claim/history rules only when `highlights` is enabled, the user is idle at the initial prompt with an empty composer, and no explicit session/continue/prompt/automation input was supplied; never overwrite user input.
- **Host update notification/dialog:** If the host supplies an update source, map availability/confirmation/apply feedback to an inline notice/surface using the same host updater service. Source-only builds keep their existing no-updater behavior.
- **Developer diagnostics (`debug.*`):** When developer tools are enabled, provide inline diagnostics for runtime/connection stats, debug overlay/snapshot, timing/turn-token toggles, and experiment toggles. `/debug` info/copy remains available regardless. Developer surfaces use inline notices/overlays and never enter alternate screen.

---

## 15. Sidebar, terminal, and overlay surfaces

### 15.1 Sidebar overlay

- There is no docked sidebar pane. Inline MUST provide a sidebar overlay opened/closed by `session.sidebar.toggle` (command palette/keybinding) and closed by Escape/back.
- Sidebar content MUST match fullscreen native sidebar functionality:
  - session title (with pending rename/fallback title handling; animations may be respected where configured);
  - context usage tokens/percent and session cost;
  - todo list with collapse/expand and remaining count when supported;
  - MCP server summary/state and actions to open `/mcps`;
  - usage-limit indicator/summary and action to open `/usage`;
  - getting-started/connect card when no provider is connected and onboarding is not dismissed, with connect action and persisted dismissal;
  - location/directory:branch label and working-directory actions (change/open worktree dialog);
  - sidebar footer status items.
- External plugin sidebar slots are not rendered inline; all built-in sidebar sections are native. The overlay scrolls internally, reflows on resize, and restores the prompt on close. `session.sidebar` config (auto/hide) has no docked-pane effect; the overlay is opened by command/keybinding.
- The prompt/statusline MUST expose key session context (title/model/agent/context/cost/todo/MCP/limits/goal) even when the sidebar overlay is closed, within available width.

### 15.2 Embedded terminal overlay and client-MCP tools

- When the server reports persistent-terminal support (`server.info.capabilities.persistentPty !== false`), inline MUST support persistent terminal sessions through the existing client APIs (`experimental.persistentPty`: list/create/snapshot/connect/remove/resize/input) and command set:
  - `/terminal` (`session.terminal`): create a new persistent terminal for the active session and open it;
  - `terminal.toggle`: open the active session’s selected/latest terminal, or create one if none exists; close/hide the overlay when already open;
  - `terminal.select`: open the terminal list surface to select/create a terminal;
  - `terminal.close`: close the overlay without deleting the persistent terminal (deletion is via list/terminal actions where supported).
- Terminal list/detail surface (replacing the fullscreen composer Terminals tab):
  - lists persistent terminals for the active session with title/foreground process/current marker;
  - actions select/open, new terminal, and delete/close as supported by the server API;
  - handles loading/error/empty states and `persistent-pty.*` events.
- Terminal overlay behavior:
  - renders an embedded terminal with initial snapshot checkpoint, live PTY output, resize propagation, keyboard input/focus, and theme palette matching the active theme (including monochrome grayscale treatment);
  - occupies the full inline surface height; no side-by-side layout; closes cleanly via `terminal.close`/toggle/leader command without sending the close key to the PTY;
  - while the terminal has focus, key input goes to the PTY except the documented surface/global escape commands; all terminal actions remain reachable by command palette/keybinding;
  - unavailable server capability hides/disables terminal commands gracefully with an explanatory notice.
- **Client-MCP / TUI tools (`client-mcp` experiment):**
  - when `experimental["client-mcp"]` is enabled and terminal capability exists, inline connects the `tui` client MCP server to the active server endpoint/location with tools:
    - `open_terminal`: opens/reuses a terminal for the session’s active session without stealing keyboard focus from the prompt; returns the opened terminal ID or an error;
    - `write_terminal`: writes text as-is to the active session’s selected/newest terminal, opening one if needed; returns success/error.
  - Since inline has no tabs, the target is the active session (and the session named by the tool call’s `sessionID` when it matches the active session/root family). Sessions not active in this TUI return the same “not open in this TUI” style error.
  - connection closes/rebinds when the experiment flag flips, location/server endpoint changes, or on exit; failures return MCP error content, never crash the UI.
- Shell/scripts/subagent/terminal list surfaces share the same list/detail shell pattern and MUST NOT render tab strips.

### 15.3 General overlay rules

- Every overlay (sidebar, diff, terminal, history, `/btw`, `/stats`, `/plugins`, goal, error details, settings, pickers) uses the inline surface stack and available terminal height, with internal scrolling, loading/error states, and a safe return to the prompt.
- Overlays never enter alternate screen or create a full-screen routed app. They MUST NOT steal terminal-native scrollback selection or install mouse handlers.
- While an overlay is open, streaming output continues to be queued/applied in order and is committed when safe; closing the overlay shows the latest transcript state.

---

## 16. Settings, configuration, and persistence

### 16.1 Inline settings surface

- `/settings` (and palette settings entries) MUST provide a searchable settings surface with categories (Appearance, Session, Input, Diffs, Alerts, Terminal, Debug/Developer as applicable). It edits inline-applicable settings through the config service and persists via `config.update`; values update live.
- Settings changes MUST serialize writes, reflect the latest saved value, and report save failures with a notice while retaining the previous effective value on error.
- External config file changes MUST be detected and applied live (config watcher), including theme, keybindings, transcript presentation, permissions, title, attention, and server/provider behavior exposed to inline.

### 16.2 Inline-owned configuration (`mini` namespace)

Existing `mini` keys remain supported and are the inline transcript/experience source of truth:

| Key | Values / behavior |
| --- | --- |
| `mini.thinking` | `show` / `hide` reasoning |
| `mini.tools` | `show` / `collapsed` / `hide` tool calls/groups (existing `show`/`hide` preserved; `collapsed` added for compact expandable summaries) |
| `mini.shell_output` | `show` / `hide` raw shell output |
| `mini.turn_summary` | `show` / `hide` turn summary |
| `mini.footer` | `show` / `hide` footer details |
| `mini.splash` | `show` / `hide` replay/session details and exit resume command |
| `mini.work_spinner` | Existing spinner choice |
| `mini.mono` | Boolean monochrome ASCII mode |
| `mini.replay` | Boolean; render history on resume/switch/resize |
| `mini.replay_limit` | Positive integer window when windowed |
| `mini.scrollback` | `windowed` (default) or `full`; full loads entire session history |
| `mini.grouping` | `auto` (group exploration/instruction runs) or `none` |
| `mini.markdown` | `rendered` or `source`; falls back to `session.markdown` when absent, then `rendered` |
| `mini.tps` | Boolean; falls back to `session.tps` when absent |
| `mini.verbosity` UI control | Existing derived preset (`quiet`/`default`/`everything`/`custom`) over thinking/tools/shell_output/turn_summary/footer |

### 16.3 Shared settings applicable to inline

| Config key | Inline effect |
| --- | --- |
| `theme.name`, `theme.mode` | Theme selection/light-dark mode; `theme.mode = dark/light` locks mode, `system` follows appearance |
| `keybinds`, `leader.timeout` | Command/input bindings and leader timeout |
| `animations` | Enable/disable UI animations (spinners/etc.) |
| `attention.notifications`, `attention.sound`, `attention.volume`, `attention.sounds` | Active-session notifications/sounds |
| `terminal.title` | Enable/clear terminal title |
| `terminal.copy` | Manual copy commands always work; `select` copy-on-select is not applicable without mouse capture |
| `prompt.editor` | Active editor selection context |
| `prompt.paste` | `compact`/`full` large-paste display |
| `prompt.hints` | Shortcut hints in footer |
| `session.new_location` | `launch`/`inherit` for `/new`, `/clear`, project selections |
| `session.permissions` | `prompt`/`autoaccept` default (CLI auto flags override) |
| `session.tps` | Fallback TPS setting when `mini.tps` absent |
| `diffs.source`, `diffs.wrap`, `diffs.tree`, `diffs.single`, `diffs.view` | Diff viewer defaults |
| `highlights` | Release highlights availability |
| `experimental["session-find"]`, `experimental["client-mcp"]`, `experimental["new-designs"]` | Feature gates where applicable; inline settings/dev surface exposes toggles consistent with fullscreen; `rich_media` has no inline effect |
| `debug.*` | Inline diagnostics/experiment toggles where exposed; `/debug` always available |

### 16.4 Fullscreen-only/ignored settings in inline

- `tabs.*`, `mouse`, `session.sidebar` (docked pane), `session.scrollbar`, `session.submit_scroll`, `session.image_preview`, `prompt.image_preview`, `diffs.fullscreen`, `scroll.*` (terminal scrolling is native), and side-pane/layout-specific terminal options have no inline effect and MUST be documented as fullscreen-only or omitted from inline settings.
- `rich_media` and any media viewer settings have no inline effect.
- Fullscreen transcript keys `session.thinking`, `session.grouping`, `session.verbosity`, `session.markdown`, and `session.tps` do not override inline-owned `mini.*` values; `session.markdown` and `session.tps` are used only as the documented fallbacks when the corresponding `mini` key is absent.
- External TUI plugin declarations (`plugins`) do not load TUI plugins inline; server plugin configuration remains server-side.
- Fullscreen mode MUST continue to read its existing settings unchanged. Editing shared keys inline must not write unrelated fullscreen-only fields.

### 16.5 Persistence

- All profile state stays under `OCGNULL_HOME` (`paths.home`/`paths.state`/`paths.log`/temp), never in upstream or host profile locations. No network/credential side effects on startup.
- Required persisted state includes:
  - `<state>/model.json`: recent models (bounded), favorites, per-model variants (existing `model-preference.ts`);
  - `<state>/prompt-history.jsonl`: bounded prompt history (text/parts metadata; no media bytes);
  - `<state>/prompt-stash.jsonl`: stash entries (same content rules);
  - `<state>/session.json`: pinned session IDs/quick-slot order;
  - directory recents, onboarding dismissal, terminal selection, and other UI state under profile state/storage;
  - config changes via the config service.
- In-memory per-process state: active/fresh session drafts, history expansion overrides, diff base/reviewed marks, open surfaces, transient editor selection. Prompt drafts are restored on session switch/return within the process; explicit stash/history provides persistence across restarts.
- Writes MUST be atomic/serialized as existing persistence helpers do; corrupt/missing files fall back to defaults without crashing the TUI.

---

## 17. Errors, recovery, startup, and shutdown

### 17.1 Startup and target errors

- Startup failure to reach the server follows existing server-connection/error behavior and leaves the terminal usable. Config resolution failure falls back to existing defaults/error handling; invalid config updates retain the last valid effective config and show a notice.
- Invalid session targets, missing sessions, invalid directories, invalid model syntax, failed forks, and hydration errors show clear inline/stderr errors without corrupting scrollback or entering alternate screen.
- While loading the initial target/catalogs/history, show a concise loading state in the footer; the prompt MUST become usable as soon as the runtime is ready. Initial prompt submission waits for readiness and reports errors in the transcript/notice.

### 17.2 Connection loss and reconnection

- When the event stream or request transport fails, inline shows a reconnecting state/notice and retries using the same backoff/reconnect policy as fullscreen/Mini. Managed-service reconnect/restart callbacks are used where available.
- After reconnection, inline MUST rehydrate the active session (messages/history, pending permissions/forms/global forms, queued prompts, subagents, session metadata), reconcile state idempotently, and resume live subscriptions without duplicating rows or dropping pending blockers.
- If the active session disappears during reconnect, follow §7.2/§4.3 deleted/missing handling. If a request fails mid-action, report the error, keep retryable surface state, and never leave a busy spinner permanent.
- `/restart` (`service.restart`) is available for managed services; failures are reported, and successful restart triggers reconnect/hydration. `/reload` (`location.reload`) reloads config/location state and applies it live.

### 17.3 Migrations, preflight, and terminal lifecycle

- Server data migration progress/errors reported by the API MUST be surfaced as inline notices/surfaces; a failed migration shows an error without silent loss.
- Startup update/preflight handoff (when applicable) completes before painting inline content and must not leave alternate-screen state, raw cursor modes, or stale renderer frames.
- `terminal.suspend` releases the renderer/terminal, suspends the process, resumes on `SIGCONT`, and restores the footer/transcript state. Both normal exit and signals (`SIGINT`, `SIGTERM`, `SIGHUP` where handled) MUST clean up timers/subscriptions, restore terminal modes/title, clear program status, and flush pending output.
- An unexpected renderer/UI error MUST be caught, terminal modes restored where possible, and a concise error with copy action shown or written to stderr; never leave the terminal in a broken state.

### 17.4 Screen and session clearing

- `app.clear` (default Ctrl-L) clears the visible display while preserving terminal scrollback and repainting the footer/prompt, matching existing Mini behavior.
- `/clear` performs session-context clearing (§7.3) and MUST NOT be confused with screen clearing or delete the server session.

---

## 18. Security, privacy, and input safety

- Inline preserves the project’s profile isolation and network boundaries:
  - state/config/session/history under `OCGNULL_HOME`; never read or adopt host/upstream tool profiles or ambient credentials unless explicitly opted in through existing env flags;
  - no unsolicited network activity on startup/idle; model/tool/plugin network use occurs only through server/provider/tool actions;
  - server connection uses existing endpoint/auth handling; secrets/tokens are never written to stdout, logs, prompt history/stash, clipboard notices, or UI output.
- Credential fields in integration/auth forms MUST be masked and never echoed/logged. OAuth URLs/codes are copyable/presented but not persisted in prompt history/stash.
- Untrusted server/model/tool/plugin text MUST be rendered through the terminal renderer or sanitized before output. Never pass raw OSC/control sequences from model/tool output to the terminal. Terminal title/OSC 7501 messages are clipped and control-character sanitized per existing rules.
- ANSI output from child tools/embedded terminals is sanitized/remapped under monochrome theme; it must not leak hue or alter terminal state outside the rendered surface.
- External TUI plugin code is never loaded inline, eliminating that code-execution/startup surface; no package install/update/network occurs for external TUI plugins. Server plugins remain server-controlled and follow existing server isolation.
- Prompt history/stash persist only required text/metadata and never image/video bytes; attachments are only sent when explicitly submitted. Export sanitization/copy actions honor user choice and do not include TUI-private configuration/secrets.
- Autoaccept permissions require explicit CLI flag/config and always honor `metadata.required === true`; forms never auto-submit.
- Inline MUST follow existing local-server authentication and egress rules through the same client/server APIs; no new bypass, direct network calls, or telemetry are introduced.

---

## 19. Acceptance criteria and verification

### 19.1 Baseline

- The existing Mini test suite MUST pass, with tests updated only where this specification intentionally changes/excludes behavior (for example removing image/media rendering from inline). Existing non-excluded functionality and tests MUST NOT be weakened or removed.
- Fullscreen TUI tests and behavior MUST remain unchanged and passing.
- Import-boundary tests MUST continue to prove the inline bundle has no Core/Server/CLI dependencies; new features MUST preserve that graph.
- New behavior MUST be covered by unit/component tests and split-footer/PTY integration tests using an isolated `OCGNULL_HOME`. Interactive/UI verification MUST use the project’s offscreen terminal test machinery rather than a live desktop.

### 19.2 CLI and startup

- Bare `ocgnull` renders the inline split-footer UI and never emits alternate-screen sequences.
- `ocgnull --fullscreen` renders the existing fullscreen TUI unchanged; `ocgnull mini` behaves as the inline alias and rejects `--fullscreen`.
- Directory validation/chdir, `--auto` and hidden aliases, `--continue`, existing/new `--session`, `--fork` validation/fork, `--prompt` plus piped stdin, `--model` format/variant, `--agent`, `--replay`/`--no-replay`, `--replay-limit`, `--standalone`, and `--server` all behave as specified.
- Invalid flags/paths/model/fork/replay-limit fail before raw terminal setup with non-zero exit; non-TTY stdout fails clearly.
- Startup target resolution, initial prompt submission after readiness, loading/error recovery, migration progress notice, preflight handoff, and exit resume command (`ocgnull -s <id>`) work.

### 19.3 Rendering, themes, and keyboard behavior

- Raw PTY output confirms split-footer mode, no alternate-screen enter/leave, stable prompt/footer, and preservation of pre-launch terminal history.
- Resize/replay reflows without duplicate rows; `app.clear` preserves scrollback and repaints footer; `/clear` does not clear scrollback.
- Keyboard navigation reaches every action without mouse; configured keybinding overrides work; leader timeout and help shortcuts are honored.
- Theme picker previews/cancels/persists; alternate/custom/system themes work; switching back to monochrome re-engages monochrome behavior.
- Monochrome check: every rendered cell uses explicit 24-bit grayscale; child tool ANSI output is grayscale; no global OSC 11 over prior shell scrollback; light/dark live updates occur; overlays/diffs/errors obey the same rules.
- Terminal title follows `terminal.title` on all supported platforms and clears on exit; OSC 7501 reports active-session working/blocked/idle state and clears on exit.

### 19.4 Sessions, workspaces, and history lifecycle

- `/sessions` search, exact-ID resolution, all/current-project toggle, pinned/quick-slot switching, rename, double-confirm delete, and switch work; inactive sessions generate no attention/status events.
- Switching while a turn runs closes only the client stream, leaves the server turn/queue intact, prevents late events from mutating the new session, and rehydrates messages, queued prompts, pending permissions/forms, subagents, catalogs, and drafts on return.
- Hydration failure and deleted active-session handling do not leave a half-switched UI; pending requests remain on the server until answered/cancelled explicitly.
- `/new`, `/clear`, `/open` project/worktree selection create fresh contexts using `session.new_location`; server creation is lazy and uses a reserved `--session` ID; agent/model/variant carry forward.
- `/cd`, `/worktrees`, `/open` worktree management, dirty-worktree force confirmation, session move, and directory recents work.
- `/fork`, `/compact`, `/undo`, `/redo`, `/background`, subagent navigation/interrupt, copy, and export options work with the specified prompt/transcript effects.

### 19.5 Prompt, composer, and input

- Multiline editing, paste modes, shell mode, mentions/files/agents/skills/references, `/skills`, slash/server commands with arguments, and editor open/realign preserve drafts and selection.
- Queued prompts hydrate/reconcile, support steer/move/cancel/undo, remain server-side across switches, and never duplicate rows; non-queuable prompts warn.
- Prompt history and stash persist/restore/dedupe/pop/list/delete and preserve text/skills/mentions/mode without media bytes.
- Editor context label/clear/send-before-prompt/not-queued/reconnect behavior works.
- Image/video attachments can be pasted/attached and are sent, but no inline image/video rendering or preview occurs; `prompt.image_preview`/`session.image_preview` have no effect.
- No-provider submission opens integrations and preserves draft; unavailable model warns/redirects.
- Footer/status displays model/agent/variant, context/cost, TPS (configured), busy counts, goal indicator, notices, hints, and recovers after reconnect/switch/config changes.

### 19.6 Permissions and forms

- Permission surfaces show complete text/diff details, all decisions/feedback options, busy/error handling, and preempt/resume other surfaces; descendant and hydrated requests are deduped.
- Autoaccept replies `once` only when not `metadata.required`, respects CLI overrides/config live changes, retries failures, and never auto-submits forms.
- All form field types, validation rules (length/pattern/format/bounds/options/custom/min-max), hidden fields, external acknowledgement, single/multi-field flows, and error states work.
- Conditional `when` fields evaluate eq/neq/multiselect/unanswered semantics, recalculate active fields immediately, and submit only active defined answers; conditional and pattern forms no longer produce “not supported” errors.

### 19.7 Models, providers, usage, and MCP

- Model picker works connected and unconnected (free models/connect action), supports search/categories/details/favorites/recent/current, select behavior with variants, connect/favorite/usage actions, cycle commands, and selection persistence.
- Agent/variant surfaces, cycles, defaults, and persistence work; `--agent`/`--model` overrides apply.
- Integration list/account management and key/OAuth auto+code/external/command methods work with open/copy/poll/cancel/error handling, never leak secrets, and return to model selection or MCP sign-in as applicable; onboarding warning/sidebar card/dismissal work.
- `/usage` list/detail, limits reload, low/limit warnings and provider limit/error recovery notices render and act correctly.
- `/mcps` and `/status` reflect all statuses/actions/errors, refresh on events, route auth-gated servers through integrations, and handle server capability errors.

### 19.8 Transcript, historical transcripts, and diffs

- Transcript renders all entry classes, streaming/finalization, Markdown, Mermaid/LaTeX text rendering, tool/shell/subagent states, notices/errors/retries, and status updates without duplicate rows after reconnect/resize.
- Every inline transcript setting in §12.2 changes already-rendered historical presentation when replay is enabled; full vs windowed history, `mini.replay`, replay limits, thinking/tools show/collapsed/hide, shell output, turn summary, grouping, markdown source/rendered, TPS, and verbosity presets are all respected at render and replay time.
- Full scrollback loads all pages; windowed mode exposes load-older with loading/error and no duplicates; expansion overrides persist per session and update history renders.
- `/timeline` and `/find` (when enabled) search/list/jump/highlight/load pages/navigate matches/close cleanly; navigation commands operate on the history surface.
- Message actions, revert/undo/redo, fork-from-message, copy last assistant/ID/transcript, and export Markdown/JSON options/destinations/sanitize/copy/file paths work.
- Shell output polling/copy, running shell kill, script cancel, subagent details, and reconnect states work.
- No image/video/media rendering appears anywhere inline; attachments and image diffs use metadata/text only.
- Diff overlay supports all sources/base picker/file tree/single patch/split-unified-auto/wrap/hunk-file navigation/review marks/help/loading/error/close with keyboard controls; image files show metadata only; no alternate screen.

### 19.9 Built-ins, overlays, and terminal

- `/btw` returns a side answer without adding conversation messages; pending/copy/scroll/error states work.
- Goal status/overlay/actions refresh on session/reconnect/events.
- Sidebar overlay shows all native sections, onboarding dismissal/connect, todo collapse, location actions, limits/MCP/context/cost, and closes cleanly.
- Notifications fire on the specified active-session triggers with dedupe, sounds, blurred-notification rules, and usage-limit exclusions; inactive sessions produce none.
- `/stats`, `/plugins`, and `/diff` work natively; `/plugins` reports built-ins/server plugins and external TUI plugins as unavailable inline.
- External TUI plugins are never loaded/resolved/installed and cause no startup failure/network activity; server plugin commands/tools remain available.
- Terminal overlay works when supported: create/list/select/open/close, snapshot/live output/resize/input/theme, capability-hidden when unsupported; ClientMCP `open_terminal`/`write_terminal` behave active-session-only without stealing focus and close cleanly on exit/flag/location changes.
- System utility surfaces behave as specified: `/pair` links/QR/copy/open/expiry, `/debug` info/copy, `/highlights` list/startup claim rules, `/help`, `/reload`, `/restart`, `/themes`, `/settings`, `/status`, and host update notification when provided.

### 19.10 Settings, persistence, recovery, and security

- `/settings` and palette setting entries search/edit all inline-applicable keys with live effect/persistence; shared keys update inline; fullscreen-only keys have no inline effect and are documented/omitted.
- External config file edits reload live; invalid saves preserve effective values with notices; config serialization avoids lost updates.
- Persistence files (`model.json`, `prompt-history.jsonl`, `prompt-stash.jsonl`, `session.json`, recents/onboarding/storage) load/save atomically, survive corrupt files gracefully, and never contain media bytes or secrets.
- Reconnect/resubscribe/hydration handles stream loss, managed service restart, request failures, missing sessions, and migration errors without wedging or duplicating UI.
- Exit/signals/suspend restore terminal state, title, program status, timers, and streams; `app.clear` versus `/clear` semantics hold.
- Profile isolation, ambient-auth opt-in, no unsolicited network, credential masking, ANSI/OSC sanitization, monochrome child-output remapping, and export/history privacy rules are verified.

### 19.11 Definition of done

- Every MUST in this document is implemented and covered by automated tests or documented offscreen verification.
- Fullscreen behavior and the import boundary remain intact.
- The default inline experience has complete parity with fullscreen for all non-excluded capabilities, including full historical transcript behavior and the diff viewer; the only user-visible differences are the explicit inline exclusions/layout adaptations in §1.2.

---

## Appendix A — Inline command surface

### A.1 Session and workspace

| Command / action | Requirement |
| --- | --- |
| `/sessions` (`/resume`, `/continue`), `session.list` | Session list/switch surface with search, exact ID, all projects, pin, quick slots, rename/delete |
| `session.quick_switch.1`…`.9` | Switch to pinned slot when available (no restorable tab UI) |
| `/new`, `session.new` | Fresh session context (lazy creation) |
| `/clear`, `session.clear` | Detach current view and open fresh session context; not screen clear |
| `/open` (`/projects`, `/project`), `open.menu` | Recent sessions/projects/worktrees; select session or fresh location |
| `/rename [title]` | Rename active session |
| `/fork`, `session.fork` | Fork full session or from a selected user message; restore prompt |
| `/compact`, `session.compact` | Compact session |
| `/undo`, `session.undo` | Stage revert and restore prompt |
| `/redo`, `session.redo` | Clear revert |
| `/copy` (`messages.copy`), session copy/ID actions | Copy last assistant text, session transcript, session ID |
| `/export`, `session.export` | Export options/copy/file |
| `/background`, `session.background` | Background blocking tools |
| `/cd [directory]`, `session.cd` | Change pending/session working directory |
| `/worktrees`, `session.move` | Worktree management/session move |
| `session.interrupt` | Interrupt active turn |
| `session.child.first`/`.next`/`.previous`, parent navigation | Subagent surface/child-parent navigation |
| `session.sidebar.toggle` | Open/close sidebar overlay |
| Session pin/delete/rename/list actions | Available in session list/surfaces |
| Tab commands (`session.tab.*`, `session.tab.select.*`) | **Excluded** inline; not registered |

### A.2 Prompt, skills, editor, and workspace input

| Command / action | Requirement |
| --- | --- |
| `/editor`, `prompt.editor` | Open draft in external editor |
| `/skills`, `prompt.skills` | Skill picker inserting skill part; also `@skill` autocomplete |
| `prompt.editor_context.clear` | Dismiss active editor selection context |
| `prompt.clear`, `prompt.submit`, `prompt.queue` | Clear/submit/queue prompt |
| `prompt.stash`, `prompt.stash.pop`, `prompt.stash.list` | Stash/pop/list prompts via persistent stash |
| `prompt.history.previous`/`.next` | Persistent prompt history navigation |
| `prompt.autocomplete.prev`/`.next`/`.hide`/`.select`/`.complete` | Autocomplete navigation/insertion |
| `prompt.paste` | Paste text/files |
| `prompt.images.view` | **Excluded** (media UI) |
| `!` shell mode, `prompt.clear`/`escape` shell bindings | Shell command submission and exit shell mode |
| Queue actions (`steer`, `queue`, `cancel`, undo queued prompt) | Specified in §8.2 |

### A.3 Models, providers, usage, MCP

| Command / action | Requirement |
| --- | --- |
| `/models`, `model.list` | Model picker (connected/free, search, favorites/recent, connect/favorite/usage actions) |
| `model.cycle_recent`, `model.cycle_recent_reverse`, `model.cycle_favorite`, `model.cycle_favorite_reverse` | Cycle model selections with warnings/notices |
| `/agents`, `agent.list`; `agent.cycle`, `agent.cycle.reverse` | Agent picker/cycle |
| `/variants` (`/thinking`, `/effort`), `variant.list`; `variant.cycle` | Variant picker/cycle |
| `/connect` (`/login`, `/auth`), `provider.connect` | Integrations/auth/account management flows |
| `/usage`, `usage.show` | Usage limits surface |
| `/mcps`, `mcp.list` | MCP management surface |
| `/status`, `opencode.status` | MCP status summary |
| `/goal` (server command) | Goal objective/pause/resume/clear; inline goal status/overlay |

### A.4 Transcript, history, and built-ins

| Command / action | Requirement |
| --- | --- |
| `/timeline` | History message timeline/jump |
| `/find` | Session find (honors `session-find` experiment) |
| Message navigation/page/home/end actions | Operate history surface; terminal-native scroll otherwise |
| `session.toggle.thinking`, `session.toggle.exploration_grouping`, `session.verbosity.cycle` | Toggle inline transcript settings and re-render history |
| `/btw [question]`, `session.aside` | Side-question answer overlay without adding conversation |
| `/diff` | Diff viewer overlay |
| `/stats` | Usage statistics overlay/document |
| `/plugins` | Built-ins/server plugin status; external TUI plugin notice |
| `/help` | Help surface |
| `session.media.view` | **Excluded** (media UI) |

### A.5 System, settings, and diagnostics

| Command / action | Requirement |
| --- | --- |
| `/settings`, `opencode.settings` | Inline settings surface |
| `/themes`, `theme.switch`; `theme.switch_mode`, `theme.mode.lock` | Theme picker, mode switching, lock/unlock |
| `/pair` (`/web`), `server.pair` | Pairing links/QR/copy/open/expiry |
| `/reload`, `location.reload` | Reload config/location state |
| `/restart`, `service.restart` | Restart managed service |
| `/debug`, `opencode.debug` | Debug info/copy surface |
| `/highlights` | Release highlights surface when highlights exist |
| `/help` (`help.show`), `/exit` (`/quit`, `/q`, `app.exit`) | Help and exit |
| `command.palette.show` | Command/settings/session palette |
| `app.clear` | Clear visible screen while preserving terminal scrollback |
| `terminal.suspend`, `terminal.title.toggle`, `app.toggle.animations`, `app.toggle.file_context`, `app.toggle.diffwrap`, `app.toggle.paste_summary` | System/input toggles |
| `/terminal`, `terminal.toggle`, `terminal.select`, `terminal.close` | Terminal overlay/list when persistent PTY supported |
| Debug overlay/console/timing/turn-token/experiment toggles (`debug.*`, `experimental.*`) | Exposed through inline debug/developer surfaces where applicable; update notification/confirmation if the host provides an updater |
| Host update notification/dialog | Surfaced inline when the host provides an updater; source-only builds keep existing no-updater behavior |

### A.6 Excluded or adapted inline

| Fullscreen item | Inline treatment |
| --- | --- |
| Session tabs, tab commands, background tab status/attention | Excluded; one active session, `/sessions` switching only |
| Composer/subagent tab strips | No tab strips; list/detail surfaces preserve actions |
| Image previews, media gallery/viewer/PiP, rich media, image rendering | Excluded; metadata-only attachments/image diffs, no image commands |
| External TUI plugins/routes/slots/panels/keymaps/markdown renderers | Not loaded inline; server plugins and native built-ins remain |
| Side-by-side sidebar/terminal/diff panes | Full-height inline overlays |
| Mouse hover/click/right-click menus/copy-on-select | Excluded; keyboard equivalents and native selection |
| `tabs.*`, `mouse`, `session.sidebar`, `session.scrollbar`/`session.toggle.scrollbar`, `session.submit_scroll`, `session.image_preview`, `prompt.image_preview`, `diffs.fullscreen`, `scroll.*` | No inline effect; must not break inline or alter fullscreen behavior |
| `rich_media` experiment | No inline effect |
