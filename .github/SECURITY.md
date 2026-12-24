# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **agent-ready-app-template** (for example, in the Better Auth integration, PostgreSQL RLS policies, Cloud Run / Terraform IAM defaults, Tauri deep-link / OAuth handling, or scaffold CLI):

1. **Do not open a public GitHub Issue** containing exploit details, credentials, or sensitive reproduction payloads.
2. Report it privately using **GitHub Security Advisories** ("Report a vulnerability" under the **Security** tab of [`theta-mynd/agent-ready-app-template`](https://github.com/theta-mynd/agent-ready-app-template/security/advisories/new)).
3. Include a clear description of the affected component (`apps/web`, `apps/api`, `apps/native`, `infra`, or `scripts`), potential impact, and minimal reproduction steps.

## Supported Versions

Security fixes are applied to `main` and the latest minor release (`0.x`).

## Public Template Secret Handling

When reporting issues or sharing logs, never include:
- Real `.env` files, OAuth client secrets, or `BETTER_AUTH_SECRET` / `INTERNAL_API_JWT_SECRET` values
- Service account JSON keys, private GCP project IDs, `*.tfvars`, or `*.tfstate*` files
- Private downstream business code or customer data
