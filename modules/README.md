# Optional Modules (`modules/`)

This directory holds optional modules for the **Standard** architecture variant, following [ADR-0009](../docs/adr/0009-optional-modules-architecture.md).

## Key Guarantees

- **Zero trace when unselected:** `scripts/init.ts` and `scripts/scaffold.ts` remove/exclude `modules/` from derived repositories. Unselected modules leave no dependencies, containers, CDK resources, CI services, or documentation.
- **Included in Release archives:** `scripts/pack-scaffold-source.ts` keeps `modules/` inside `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` so consumers can install modules offline or pinned to a tag.
- **Dual-path installation:**
  - At init/scaffold time: `--with=<m1,m2>` on `bun run init` or `scripts/scaffold.ts`.
  - After scaffolding: `bun run add <module>` (or `bunx github:theta-mynd/agent-ready-app-template add <module>`).
- **Safe, idempotent patching:** Shared files carry `arat:module:<slot>` comment anchors. Inserted blocks are wrapped in `arat:module:<id>:start` / `end` markers so re-running `add` produces zero diff. Missing anchors are never guessed; exact manual edits are printed instead.

## Directory Layout

Each module lives at `modules/<id>/`:

```text
modules/<id>/
  module.json          # Schema v1 manifest (id, supportedClouds, requires, files, patches, postInstallCommands)
  files/               # Files copied into the target repository (rewritten for slug/crate/infra path)
    docs/modules/<id>.md   # Required: when to use, when PostgreSQL is enough, lowest Tokyo monthly cost
```

## Mandatory Per-Module Contract

1. **API code (`apps/api/src/<id>.rs`):** `tenant_id: Uuid` required on every public operation; timeout `< 10s`; outages map to Connect `unavailable` (caches degrade gracefully to miss).
2. **Local substitute:** Configurable host port env var bound to `${COMPOSE_HOST_IP:-127.0.0.1}`; all tests run without cloud credentials.
3. **Tests:** Cross-tenant isolation, outage handling, and store limits/invariants.
4. **IaC (`infra/aws/standard/` initially):** Encryption, backup/PITR/versioning, environment-aware deletion protection, and least-privilege API task-role IAM.
5. **Documentation (`docs/modules/<id>.md`):** When to use vs. PostgreSQL 18, consistency/isolation boundary, and lowest monthly cost in Tokyo (`ap-northeast-1`).
