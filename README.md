# System Atlas

**Open a React + Express project, see it as a system map, and get a bug fix that was proven before it reaches your code.**

System Atlas is a local developer tool. It reads your code, runs the app in a real browser, finds a bug, tries a fix in a separate copy, and saves the fix as a git branch only after checking that the error is gone.

![System map after a recording: deleteMessage() is red, and the verified fix is saved on branch atlas/fix-1](docs/media/applied.png)

▶️ **[Watch the demo (49 seconds)](docs/media/demo.mp4)**: from opening a project to a verified fix, recorded on the real app. The two waiting parts are sped up 4x.

> **Status:** a portfolio project, feature-frozen in December 2026. The full flow works, but it detects **one** kind of bug so far. See [Limits](#limits).

## The problem

A static checker can guess that something is wrong, but it can't show the bug happening. A suggested fix can look right and still break something else. System Atlas looks for evidence at each step:

| Step | What happens | Evidence |
|---|---|---|
| **Map** | Reads client calls, Express routes and database tables, and connects them | File and line for each part |
| **Record** | Starts the app and uses it in Chromium | The requests and errors that really happened |
| **Find** | Compares the map with the recording | "Guess from the code" becomes "Seen in the recording" |
| **Fix** | Patches a copy, then repeats the tests and the recording | `Verified` only if the error is gone |
| **Apply** | Saves the fix on a new branch, `atlas/fix-N` | Your working files and current branch stay as they were |

## Example

The demo project deletes a message. The server answers `204 No Content`, but the client still tries to read JSON, so it crashes. System Atlas finds it and proves this one-line fix:

```diff
   const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });
+  if (res.status === 204) return null;
   return res.json();
```

| The map, from code only | The bug, confirmed by a recording |
|---|---|
| ![System map drawn from the code](docs/media/map.png) | ![Finding with evidence from the code and the recording](docs/media/finding.png) |

## Try it

You need Node.js 22+, pnpm 10.28.0 and git.

```sh
pnpm install --frozen-lockfile
pnpm --filter @system-atlas/recorder exec playwright-core install chromium
pnpm build
pnpm atlas fixtures/team-chat
```

This shows the map and the finding. Recording and fixing also need the target project's own dependencies and a small `.system-atlas/run.json` file. The [technical guide](docs/PANDUAN.md) (in Indonesian) explains both.

**Only open projects you trust.** With your permission, System Atlas runs the project's code on your machine, and it is not a sandbox.

## How it is built

```mermaid
flowchart LR
  P[Your project] --> A[analyzer]
  P --> C[recorder]
  A --> F[findings]
  C --> F
  F --> X[fixer]
  X -->|tests| R[runner]
  X -->|records again| C
  X -->|verified| G[branch atlas/fix-N]
```

A TypeScript monorepo with nine packages: the five above, plus `schema` (Zod types shared by all), `server`, `cli` and `web` (React 19, with a custom SVG map).

Some decisions worth a look:

- **Apply never checks out a branch.** It writes git objects and one new ref directly, so your working tree, index, HEAD, config and hooks are untouched. See [`packages/fixer`](packages/fixer).
- **The project's own text is untrusted.** The UI renders it only as text. The server listens on `127.0.0.1` and requires a session token.
- **A test run has to prove it passed.** The runner handles cases where a test tool can look green after something failed, and it marks flaky tests.

The last full run on Linux (15 December 2026) passed 4,243 tests with 0 failures; 13 more are known gaps marked as expected failures, and 16 were skipped.

The project was built with AI coding agents in planner, coder, tester and reviewer roles. This repository is a clean snapshot: the working history stays private.

## Limits

- **One bug rule:** reading JSON from an empty `204` response. Other bugs are not detected.
- **One stack:** React + Express, with Vitest or Jest.
- **Not tried on enough real projects:** the full find-and-fix flow is proven on the demo project, not on a range of real apps.
- **Windows is less proven:** the last full Windows run had one failing test, and its correction has not been rerun there.

If I continued, the next step would be exploring the app automatically and turning browser errors, `5xx` responses and hanging requests into reproducible findings.

## License

[MIT](LICENSE)
