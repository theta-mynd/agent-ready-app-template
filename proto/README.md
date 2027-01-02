# Protobuf & Connect RPC Contracts (`proto/`)

This directory contains the canonical Protocol Buffers (`.proto`) service and message contracts shared between the SvelteKit BFF (`apps/web/`) and the Rust Connect RPC backend (`apps/api/`) in the **Standard** architecture.

## Contracts

| Package | File | Service | Purpose |
| :--- | :--- | :--- | :--- |
| `common.v1` | [`common/v1/error.proto`](./common/v1/error.proto) | — | Shared `ErrorReason` detail message for machine-readable Connect RPC error reasons. |
| `tenant.v1` | [`tenant/v1/tenant.proto`](./tenant/v1/tenant.proto) | `TenantService` | Personal tenant provisioning (`EnsurePersonalTenant`), tenant listing (`ListTenants`), active tenant resolution (`GetActiveTenant`), and member/invitation management (`ListMembers`, `InviteMember`, `RevokeInvitation`, `UpdateMemberRole`, `RemoveMember`). |
| `todo.v1` | [`todo/v1/todo.proto`](./todo/v1/todo.proto) | `TodoService` | Tenant-scoped TODO CRUD (`ListTodos`, `CreateTodo`, `UpdateTodo`, `ToggleTodo`, `DeleteTodo`) matching the Light TODO sample model extended with `tenant_id` and `created_by_user_id`. |

## Linting & Breaking-Change Checks

This repository uses [Buf v2](https://buf.build/docs/) configured via root [`buf.yaml`](../buf.yaml) (`STANDARD` lint rules, `FILE` breaking-change rules).

Run lint from the repository root:

```bash
bunx @bufbuild/buf lint
```

Check formatting and breaking changes against `main`:

```bash
bunx @bufbuild/buf format -d --exit-code
bunx @bufbuild/buf breaking --against '.git#branch=main'
```

## Code Generation

### TypeScript (`apps/web/`)

[`buf.gen.yaml`](../buf.gen.yaml) generates TypeScript descriptors into `apps/web/src/lib/gen/` using `protoc-gen-es` v2 (`target=ts`, `import_extension=js`), ready for `@connectrpc/connect` v2 and `@bufbuild/protobuf` v2.

Once `@bufbuild/protoc-gen-es` is installed in `apps/web/`:

```bash
PATH="$PWD/apps/web/node_modules/.bin:$PATH" bunx @bufbuild/buf generate
```

### Rust (`apps/api/`)

The Rust backend compiles `.proto` files directly from `proto/` at build time (via `prost-build` and `pbjson-build` in `apps/api/proto-build/`). Each crate compiles only the directories that its `build.rs` lists, and includes the generated module tree from `OUT_DIR/packages.rs`, as `apps/api/src/proto.rs` does. No generated Rust files are committed into the repository.

**Adding a directory (`proto/<name>/`):** Add `"<name>"` to the list in `apps/api/build.rs`, or to the `build.rs` of the domain crate that implements it ("Domain crates" in [`apps/api/README.md`](../apps/api/README.md)). The build does not warn about a directory that no crate lists: its module is just missing from `proto`. A new version or file in a listed directory needs no edit.
