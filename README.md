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

From the repository root, run `npm ci` on Node.js 20 or newer. This builds the pinned browser assets used by the CTMS command center pages into `frontend/vendor/`. Serve the `frontend/` directory on the configured frontend origin and use the existing backend API. Run `npm run build:frontend` after changing the vendor entry point.
