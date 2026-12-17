# CTMS — Security Operations Platform

CTMS helps analysts triage incidents and track the systems and patches involved in their response. The screenshots below show the application using a test database.

## Triage and investigation

In **Exposure Atlas**, compare threats by type and severity, select a heatmap cell to inspect its records, and review recent incident activity. Open the incident queue to investigate a specific case.

![Exposure Atlas showing a threat severity heatmap, five open incidents, and recent incident activity](docs/screenshots/exposure-atlas.png)

In **Incidents**, filter the queue by severity, status, or date. Select a case to see its affected system, assigned analyst, and recorded activity. Update its status or resolve it from the investigation pane.

![Incident queue beside the investigation of a critical, open incident on Endpoint Gateway](docs/screenshots/incidents-workspace.png)

Use the **Systems** register to find an affected asset and the **Vulnerabilities** register to review recorded weaknesses. In **Patches**, record which patch was applied to a system, when it was applied, and which analyst applied it.

### Optional AI Incident Triage Assistant

1. Run Ollama on the same machine as the CTMS backend, listening on the IPv4 loopback address `127.0.0.1:11434`. Confirm `ollama list` shows your locally fine-tuned `sentinel-lite-v2:latest` model.
2. Set `CTMS_AI_TRIAGE_ENABLED=true` in the backend environment and restart CTMS. The assistant is disabled by default.
3. Sign in as an Admin, Analyst, or Viewer. Open an incident and select **AI Analysis** below **Recorded activity**. Review the incident summary, suggested severity, missing information, and defensive recommendations.

CTMS validates the current session and incident-reading role on each analysis request. The request reads the incident date and status, threat name, type and recorded severity, and system name. CTMS sends those fields to local Ollama over IPv4 loopback, validates the response fields and size, and displays the result as plain text. Analysis issues a single incident read. Incident records, audit history, and notifications are outside that operation. Verify the suggestions against the incident evidence before acting. [Ollama generation API](https://docs.ollama.com/api/generate)

The investigation remains usable when analysis is disabled, busy, unavailable, invalid, or times out after 45 seconds. Closing the investigation or selecting a different incident cancels the browser request and clears the displayed analysis.

Browser tests against the installed `sentinel-lite-v2:latest` model passed for two synthetic incidents, a phishing report and repeated failed sign-ins, on an isolated database with migration 002 applied. To repeat the check, run **AI Analysis** on a synthetic incident, confirm all four fields appear, and refresh to verify the recorded status and severity are unchanged. The automated regressions use mocked model responses to cover authorization, read-only access, response validation, cancellation, and service failures.

## Release verification

The [CI workflow](.github/workflows/regression.yml) installs both lockfiles, builds the browser assets, and runs the regression suite with disposable MySQL and Chromium. The [clean-checkout run on `main`](https://github.com/MansoorAhmadJan/THREAT-Mangment-System/actions/runs/47285699909/job/144881744821) at [`347fa45`](https://github.com/MansoorAhmadJan/THREAT-Mangment-System/commit/347fa455b8a321d553b2b66cb6a951ff66811d3d) reported:

```text
# tests 131
# suites 0
# pass 131
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

The [middleware unit test](cybesec%20backen/test/auth.session.test.js) checks that the role comes from the current session and that the same token receives HTTP 401 once the session lookup stops returning an active session. The [MySQL integration tests](cybesec%20backen/test/users.password.mysql.test.js) separately confirm that previously issued tokens receive HTTP 401 after password reset or account disablement, that the target sessions are removed, and that the administrator's session remains valid.

### Known limitations

- Body and route-parameter checks run before database writes. Validation is defined per endpoint, so check the relevant route for its accepted fields and constraints.
- The clean-checkout run used disposable MySQL and Chromium. The hosted deployment still needs verification against its public HTTPS origin, reverse proxy, deployed database, and Socket.IO connection.

See the [test environment guide](cybesec%20backen/test/README.mysql.md) to reproduce the regression run.

## Frontend development

From the repository root, run `npm ci` on Node.js 20 or newer. This builds the pinned browser assets, including the local PDF exporter, into `frontend/vendor/`. Serve `frontend/` from `http://localhost:5500` or `http://127.0.0.1:5500` and run the backend on port 3000. These development origins are allowed by default. Install and start the backend from `cybesec backen/` with its environment configured from [the example](.env.example).

## Hosted deployment

Use HTTPS and follow the [migration 002 deployment runbook](migrations/002_add_user_sessions.md) before opening traffic. Build on Node.js 20 or newer and deploy the entire `frontend/` directory, including `frontend/vendor/`. The static host must serve `.js` files with a JavaScript MIME type so PDF export can load its module.

Set `CTMS_FRONTEND_ORIGINS` in the backend process to the comma-separated list of exact frontend origins, such as `https://ctms.example.org,https://ctms-staging.example.org`. Include the port when it differs from the scheme's default. The configured list replaces the local defaults and applies to HTTP CORS and browser Socket.IO connections.

- **Same origin.** Serve the frontend from the public origin and forward `/api/` and `/socket.io/` to the backend on port 3000. Forward WebSocket upgrades on `/socket.io/`. The frontend defaults to these same-origin paths on hosted domains.
- **Separate origins.** Set `CTMS_API_BASE_URL` in the frontend build environment to the full public API base, such as `https://api.example.org/api/`. The Socket.IO client uses the API origin by default. If it uses a separate host, set `CTMS_SOCKET_URL` to that HTTPS origin, such as `https://events.example.org`. Serve and proxy `/socket.io/` there, including the client script, polling requests, and WebSocket upgrades. Configure the same backend origin allowlist on every node serving either transport.

Pass the frontend settings to `npm ci` at build time or rerun `npm run build:frontend` with those settings before publishing. The resulting URLs are public browser configuration. Keep database, signing, and mail secrets in the backend environment. For audit timestamps, use UTC on both the Node.js host and MySQL sessions so MySQL `DATETIME` values are written and read in the same timezone.

From the deployed frontend, verify login, a protected API read, and a Socket.IO connection with a controlled account. Confirm the browser uses the intended HTTPS endpoints, an allowed origin receives CORS headers, and PDF export works with the shipped local assets.
