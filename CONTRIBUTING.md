# Contributing

This repository is maintained with the help of AI coding agents. Whether a change comes from a
person or an agent, it must follow the engineering rules in [`AGENTS.md`](AGENTS.md) and the commit
message conventions below.

## Commit messages

Flow Capture follows [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).
Every commit message must be written in **English**.

### Format

```text
<type>(<scope>)!: <subject>

<body>

<footer>
```

- `type` is required and must be one of the types listed below.
- `scope` is optional but recommended. When present, it is a lowercase noun naming the affected
  area, wrapped in parentheses.
- `!` is used only for incompatible changes and must be paired with a `BREAKING CHANGE:` footer.
- A blank line separates the subject from the body, and the body from the footer.

### Subject line

- Use the imperative mood, as if completing the sentence "Apply this commit to …".
- Write it in English, start the subject after the colon with a lowercase letter, and do not end it
  with a period.
- Keep the whole header at 72 characters or fewer.
- Describe the effect of the change, not the editing process. Prefer
  `reject expired history cursors` over `fix cursor bug` or `updated code`.
- Do not prefix the subject with ticket numbers, "This commit", or dates; put references in the
  footer.

### Types

| Type       | Use for                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------ |
| `feat`     | A user-visible capability or behavior change                                               |
| `fix`      | A defect correction                                                                        |
| `docs`     | Documentation-only changes                                                                 |
| `style`    | Formatting or whitespace changes that do not affect behavior                               |
| `refactor` | A code change that neither fixes a defect nor adds a feature                               |
| `perf`     | A performance improvement                                                                  |
| `test`     | Adding or correcting tests only                                                            |
| `build`    | Build scripts, build configuration, packaging, or native artifact handling                 |
| `ci`       | Continuous-integration configuration or automation                                         |
| `chore`    | Maintenance work, dependency bumps (with the `deps` scope), and repository metadata        |
| `revert`   | Reverting an earlier commit; the body must name the reverted hash and explain the reversal |

### Scopes

Use a lowercase scope that matches the owning layer or module. Common scopes are:

`main`, `preload`, `renderer`, `native`, `ipc`, `proxy`, `mcp`, `logs`, `settings`, `ui`, `styles`,
`deps`, `build`, `docs`, `security`.

Omit the scope when a change spans several unrelated areas. Do not invent compound scopes such as
`main+renderer`.

### Body

- Write a body for every change that is not trivial; a subject alone is not enough for behavior,
  security, data-format, or cross-layer changes.
- Explain **what changed and why**: the problem, the chosen approach, important constraints,
  tradeoffs, and any user-visible or compatibility impact. Do not restate the diff line by line.
- Wrap lines near 72 columns and separate independent points with `-` bullets.
- Keep test and validation output out of the commit message; report it in the pull request or the
  final summary instead.

### Footers

Use trailers after a blank line at the end of the body:

```text
BREAKING CHANGE: the old packetRef format is rejected; refetch cursors after upgrading
Refs: #123
Closes: #123
```

- `BREAKING CHANGE:` is mandatory when the header contains `!` and must explain what breaks and
  how to migrate.
- Use `Refs:` for related issues or pull requests and `Closes:` when the commit resolves an issue.
- Do not add AI or tool attribution trailers (for example `Generated with …` or
  `Co-authored-by: <agent>`) unless a human explicitly asks for them.

### One logical change per commit

- Commit only the files that belong to the same logical change. Do not mix drive-by formatting,
  dependency bumps, or refactors with behavior changes.
- Never commit build output (`out/`, `dist/`), credentials, captured traffic, or other generated or
  private data.
- Do not leave `WIP`, `tmp`, or `fixup!` commits on `main`; squash or rebase them before submitting.
- Stage files explicitly, review `git status` and `git diff --cached` before committing, and run
  the validation required by [`AGENTS.md`](AGENTS.md) for the change scope.

### Examples

A good commit:

```text
feat(mcp): add read-only local MCP access to captured traffic

Expose retained live and persisted HTTP/WebSocket captures to local MCP
clients without routing data through the Renderer.

- Add a loopback-only Streamable HTTP service and a packaged stdio bridge.
- Require a separately stored Bearer token and validate Host and Origin.
- Add settings, IPC, preload, and Renderer wiring, plus live/history tests.

Closes: #42
```

Bad examples:

```text
update files
fix: bug
WIP
feat: Added MCP support.
```
