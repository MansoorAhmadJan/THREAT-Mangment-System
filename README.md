# Threat Management System

An ongoing security-focused software learning project exploring the organization and management of cybersecurity-related information.

## Project status

This is a work in progress. Development, documentation and security review are ongoing. It is not intended to represent a production-ready security product.

## Learning objectives

- Organize information into a structured application.
- Build foundational software engineering skills.
- Apply secure development principles and document improvements over time.

Further documentation will be added after the relevant development and review milestones are complete.

## Frontend development

From the repository root, run `npm ci` on Node.js 20 or newer. This builds the pinned browser assets, including the local PDF exporter, into `frontend/vendor/`. Serve `frontend/` from `http://localhost:5500` or `http://127.0.0.1:5500` and run the backend on port 3000. These development origins are allowed by default. Install and start the backend from `cybesec backen/` with its environment configured from [the example](.env.example).

## Hosted deployment

Use HTTPS and follow the [migration 002 deployment runbook](migrations/002_add_user_sessions.md) before opening traffic. Build on Node.js 20 or newer and deploy the entire `frontend/` directory, including `frontend/vendor/`. The static host must serve `.js` files with a JavaScript MIME type so PDF export can load its module.

Set `CTMS_FRONTEND_ORIGINS` in the backend process to the comma-separated list of exact frontend origins, such as `https://ctms.example.org,https://ctms-staging.example.org`. Include the port when it differs from the scheme's default. The configured list replaces the local defaults and applies to HTTP CORS and browser Socket.IO connections.

- **Same origin.** Serve the frontend from the public origin and forward `/api/` and `/socket.io/` to the backend on port 3000. Forward WebSocket upgrades on `/socket.io/`. The frontend defaults to these same-origin paths on hosted domains.
- **Separate origins.** Set `CTMS_API_BASE_URL` in the frontend build environment to the full public API base, such as `https://api.example.org/api/`. The Socket.IO client uses the API origin by default. If it uses a separate host, set `CTMS_SOCKET_URL` to that HTTPS origin, such as `https://events.example.org`. Serve and proxy `/socket.io/` there, including the client script, polling requests, and WebSocket upgrades. Configure the same backend origin allowlist on every node serving either transport.

Pass the frontend settings to `npm ci` at build time or rerun `npm run build:frontend` with those settings before publishing. The resulting URLs are public browser configuration. Keep database, signing, and mail secrets in the backend environment. For audit timestamps, use UTC on both the Node.js host and MySQL sessions so MySQL `DATETIME` values are written and read in the same timezone.

From the deployed frontend, verify login, a protected API read, and a Socket.IO connection with a controlled account. Confirm the browser uses the intended HTTPS endpoints, an allowed origin receives CORS headers, and PDF export works with the shipped local assets.
