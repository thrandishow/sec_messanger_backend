# Browser acceptance tests

Run from `project_back`, with its sibling `../project_front`. These tests use **Node 24**, Docker, the Rust toolchain, and full Chromium (not just the headless shell). Run Chromium as a non-root user. No application server, TLS certificate or existing PostgreSQL database is needed.

```sh
# Install the locked dependencies on a development machine, not the live server.
npm ci
npm ci --prefix ../project_front
npm ci --prefix test/browser
node test/browser/node_modules/playwright/cli.js install chromium

# Rebuild the Rust binaries and same-origin web export, then run all browser cases.
npm run test:browser
```

On Linux, use Playwright's `install --with-deps chromium` when the required system libraries are not installed. For a focused run using fresh local builds, run `node scripts/test-postgres.mjs --test-concurrency=1 test/browser/engagement.test.ts`. The suite is separate from the default backend-only tests.

**Existing offline tooling:** `SHIFR_PLAYWRIGHT_MODULE` accepts an absolute path to the matching `playwright` package directory; `PLAYWRIGHT_BROWSERS_PATH` points to its installed browsers. When invoking the runner directly, `SHIFR_WEB_DIST` overrides the prebuilt Next export (default `../project_front/out`); the harness normally runs the debug binaries built by Cargo (including a custom `CARGO_TARGET_DIR`). `API_BINARY` / `BROKER_BINARY` take precedence for nonstandard build layouts; make sure explicit overrides refer to the current source revision. Set `TMPDIR` to a writable temporary directory if needed.

The command first runs the full-service cases below, then the frontend's `test:browser:lifecycle` cases. The latter use a controlled HTTP/WebSocket transport in Chromium to exercise delayed acknowledgements, failures and retries; they do not count as additional real-service integration runs.

## What the tests prove

- An exported Next page authenticates two synthetic users through the Rust API, receives the same broker message over their real WebSockets and finds the persisted message in history.
- Admin forms add/remove membership from either side. An open session loses access on revocation. Scoped and shared rooms appear in the right sidebar group without reload; the creation form requires an explicit audience. A member can read a channel but cannot publish there or see another department's channel.
- With all 20 real broker slots occupied, a user can open another visible department room: the browser observes a PART then a JOIN, shows the message committed before subscribing, and receives the next one live without duplication or reload.
- An author sees the server's first-read time, independently grouped emoji counts and the live actor list as another client adds/removes reactions. A rendered but offscreen history row remains unread until scrolled into view.
- The hidden-tab case switches **real Chromium tabs** in a fresh temporary profile. It asserts the receiving document is actually hidden, observes delivery while hidden, then brings it forward and verifies the persisted read. It does not redefine visibility, fake a clock, or connect to a user's browser.
- The resource scenario uploads synthetic bytes through the editor, filters the catalogue through the reader UI, downloads through an actual browser click, and opens the same file URL as a different synthetic user. Moving a folder revokes access to the old URL for its former audience and grants it to the new audience.
- Two editors open the same folder or item. A stale rename cannot restore broader access, a stale publication cannot attach a file after its destination audience changes, and a title edit cannot undo another editor’s file replacement. Each losing form must show a conflict; the tests check the saved state through a separate session.

`test-postgres.mjs` starts its own uniquely named, tmpfs-backed PostgreSQL 17 container with a random loopback port and removes it on exit. Each case gets an independent database, loopback-only broker/API/proxy, generated password, and fresh browser contexts. A synthetic SQLite seed is imported by the real application; the tests run against PostgreSQL. The harness checks the container/image/mount/port before starting. The proxy serves only the chosen export and the locally started Rust API; unknown origins are blocked in the browser. No Compose deployment, `.env`, personal cookies, external link traversal, or screenshots are used.
