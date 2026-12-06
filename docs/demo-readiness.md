# CTMS demo readiness

Use this checklist before presenting CTMS or recording a walkthrough. It is a preparation aid, not evidence that a deployment has passed verification.

## Prepare

- Use an isolated test database with synthetic incidents, systems and accounts. Apply migration 002 according to the [deployment runbook](../migrations/002_add_user_sessions.md).
- Follow the [README](../README.md) for the local frontend and backend setup. Build the browser assets before recording.
- Keep credentials, environment files, personal data and live incident information out of screenshots and recordings.
- If demonstrating AI triage, enable it explicitly and confirm the local Ollama model is available. Otherwise leave it disabled.

## Walkthrough

- Sign in using a controlled demo account.
- Open Exposure Atlas and show the severity overview.
- Select a synthetic incident in the incident queue and review its recorded details.
- If enabled, use AI Analysis and review the four displayed fields. Explain that the output is advisory and verify that the incident status and severity remain unchanged after refreshing.
- Show Systems, Vulnerabilities and Patches using synthetic records.
- Sign out when finished.

## Before sharing

- Review the whole recording for private data or secrets.
- Describe local demonstration and hosted deployment as separate verification activities.
- If presenting a hosted instance, complete the hosted checks in the README before claiming deployment readiness.
- Keep the original incident evidence separate from AI recommendations.
