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
3. Sign in as an Admin, Analyst, or Viewer. Open an incident and select **AI Analysis** for a summary, suggested severity, missing information, and defensive recommendations.

The request reads the incident date and status, threat name, type and recorded severity, and system name. CTMS sends those fields to local Ollama and returns its suggestions to the browser as plain text for analyst review. Verify the suggestions against the incident evidence before acting. The rest of the investigation panel stays available when analysis is disabled, busy, or unavailable. [Ollama generation API](https://docs.ollama.com/api/generate)

The automated backend and browser regressions cover the assistant with synthetic incident data and mocked model responses. To smoke-test your installed model, select **AI Analysis** on a test incident and confirm all four result fields appear. Stop Ollama and repeat the request to verify the unavailable message.

## Release verification

The [CI workflow](.github/workflows/regression.yml) installs both lockfiles, builds the browser assets, and runs the regression suite with disposable MySQL and Chromium. All 124 tests passed on the V1.0 application revision, including session revocation, role enforcement, UTC date boundaries, CSV handling, and filtered PDF downloads. See the [test environment guide](cybesec%20backen/test/README.mysql.md).

Live deployment verification is pending. The hosted deployment checks below cover the operator's public HTTPS origin, reverse proxy, deployed database, and Socket.IO connection.

## Frontend development

From the repository root, run `npm ci` on Node.js 20 or newer. This builds the pinned browser assets, including the local PDF exporter, into `frontend/vendor/`. Serve `frontend/` from `http://localhost:5500` or `http://127.0.0.1:5500` and run the backend on port 3000. These development origins are allowed by default. Install and start the backend from `cybesec backen/` with its environment configured from [the example](.env.example).

## Hosted deployment

Use HTTPS and follow the [migration 002 deployment runbook](migrations/002_add_user_sessions.md) before opening traffic. Build on Node.js 20 or newer and deploy the entire `frontend/` directory, including `frontend/vendor/`. The static host must serve `.js` files with a JavaScript MIME type so PDF export can load its module.

Set `CTMS_FRONTEND_ORIGINS` in the backend process to the comma-separated list of exact frontend origins, such as `https://ctms.example.org,https://ctms-staging.example.org`. Include the port when it differs from the scheme's default. The configured list replaces the local defaults and applies to HTTP CORS and browser Socket.IO connections.

- **Same origin.** Serve the frontend from the public origin and forward `/api/` and `/socket.io/` to the backend on port 3000. Forward WebSocket upgrades on `/socket.io/`. The frontend defaults to these same-origin paths on hosted domains.
- **Separate origins.** Set `CTMS_API_BASE_URL` in the frontend build environment to the full public API base, such as `https://api.example.org/api/`. The Socket.IO client uses the API origin by default. If it uses a separate host, set `CTMS_SOCKET_URL` to that HTTPS origin, such as `https://events.example.org`. Serve and proxy `/socket.io/` there, including the client script, polling requests, and WebSocket upgrades. Configure the same backend origin allowlist on every node serving either transport.

Pass the frontend settings to `npm ci` at build time or rerun `npm run build:frontend` with those settings before publishing. The resulting URLs are public browser configuration. Keep database, signing, and mail secrets in the backend environment. For audit timestamps, use UTC on both the Node.js host and MySQL sessions so MySQL `DATETIME` values are written and read in the same timezone.

From the deployed frontend, verify login, a protected API read, and a Socket.IO connection with a controlled account. Confirm the browser uses the intended HTTPS endpoints, an allowed origin receives CORS headers, and PDF export works with the shipped local assets.
