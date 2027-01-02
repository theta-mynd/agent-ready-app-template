# Optional Modules (`modules/`)

This directory holds optional modules for the **Standard** architecture variant, following [ADR-0009](../docs/adr/0009-optional-modules-architecture.md).

## Key Guarantees

- **Zero trace when unselected:** `scripts/init.ts` and `scripts/scaffold.ts` remove/exclude `modules/` from derived repositories. Unselected modules leave no dependencies, containers, CDK resources, CI services, or documentation.
- **Included in Release archives:** `scripts/pack-scaffold-source.ts` keeps `modules/` inside `agent-ready-app-template-vX.Y.Z-scaffold-source.tar.gz` so consumers can install modules offline or pinned to a tag.
- **Dual-path installation:**
  - At init/scaffold time: `--with=<m1,m2>` on `bun run init` or `scripts/scaffold.ts`.
  - After scaffolding: `bun run add <module>` (or `bunx github:theta-mynd/agent-ready-app-template add <module>`).
- **Safe, idempotent patching:** Shared files carry `arat:module:<slot>` comment anchors. Inserted blocks are wrapped in `arat:module:<id>:start <slot>` / `arat:module:<id>:end <slot>` markers so re-running `add` produces zero diff. Missing anchors are never guessed; exact manual edits are printed instead.

## Directory Layout

Each module lives at `modules/<id>/`:

```text
modules/<id>/
  module.json          # Schema v1 manifest (id, supportedClouds, requires, files, patches, postInstallCommands)
  files/               # Files copied into the target repository (rewritten for slug/crate/infra path)
    docs/modules/<id>.md   # Required: when to use, when PostgreSQL is enough, lowest Tokyo monthly cost
```

## Writing `module.json`

`scripts/modules.ts` defines and validates the schema (`ModuleManifest`), and `STANDARD_MODULE_ANCHORS` in the same file lists every anchor.

- **Paths:** Write `target` as in this repository (`infra/aws/standard/...`). The installer maps it to `infra/` in a derived project. It does not map `postInstallCommands`, so write those for a derived project (`cd infra && ...`).
- **One patch per anchor:** The markers name the module and the slot, so a module can patch an anchor of a file only once. Put everything for that anchor into one `content`.
- **Imports:** When `content` for a `.ts` file starts with `import`, the installer puts a blank line after the start marker. Biome then sorts the imports of the module on their own and leaves the markers in place.
- **`ensureTrailingComma`:** Set it for entries of an object or array that has no trailing comma (`apps/web`, `infra/`).
- **`dedupeTomlKeys`:** Set it for every patch of `Cargo.toml`. Modules can then share a crate: the installer leaves out a line that the same TOML table already has, and prints a manual edit when the versions or features differ. Write the line of a shared crate exactly as the other modules do. When a module needs a feature of a crate that the API already has, add the line of that crate, too, exactly as in `apps/api/Cargo.toml`. A project that was created without the feature then gets a manual edit and not a compile error.
- **`.proto` files:** `apps/api/build.rs` compiles only the directories of `proto/` that it lists. Add the directory of the module at `api-proto-packages`.
- **Domain crates:** When a crate outside the API library can add something to the module, as a workflow to `orchestration`, give `Domain` a field for it at `api-domain-fields`, and read it from `domains` in `api-server-setup` and `api-test-setup`.
- **JSON files:** Use `kind: "json"`. The installer adds a missing key and never changes an existing one.
- **Generated files** (`Cargo.lock`, `bun.lock`, license notices, TypeScript stubs): Do not patch them. List the commands that regenerate them in `postInstallCommands`.
- **CDK stacks:** `infra/aws/standard/test/stacks.test.ts` checks the exact list of stacks. A module that adds a stack also patches `cdk-test-dev-stacks` and `cdk-test-prod-stacks`.
- **Re-running `init`:** Re-running `bun run init` on an initialized Standard project preserves installed module anchor blocks in regenerated files (`compose.yaml`, `apps/web/.env.example`, `.github/workflows/aws-cdk-ci.yml`) and keeps `modules` in `.arat.json`.

## Mandatory Per-Module Contract

1. **API code (`apps/api/src/<id>.rs`):** `tenant_id: Uuid` required on every public operation; timeout `< 10s`; outages map to Connect `unavailable` (caches degrade gracefully to miss).
2. **Local substitute:** Configurable host port env var bound to `${COMPOSE_HOST_IP:-127.0.0.1}`; all tests run without cloud credentials.
3. **Tests:** Cross-tenant isolation, outage handling, and store limits/invariants. They use `TestApp` of `apps/api/test-support`, which sets up the module at `api-test-setup`. Helpers for the tests of the domains that use the module go into that crate, too (`api-test-mods`, `api-test-dependencies`), as in `files`.
4. **IaC (`infra/aws/standard/` initially):** Encryption, backup/PITR/versioning, environment-aware deletion protection, and least-privilege API task-role IAM.
5. **Documentation (`docs/modules/<id>.md`):** When to use vs. PostgreSQL 18, consistency/isolation boundary, and lowest monthly cost in Tokyo (`ap-northeast-1`).
