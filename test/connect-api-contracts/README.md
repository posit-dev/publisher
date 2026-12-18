# Connect API Contract Tests

Contract tests that validate the HTTP requests Publisher sends **to Posit Connect** and how it parses Connect's responses. Tests run against the mock Connect server from `@posit-dev/mock-connect` and exercise the shared `@posit-dev/connect-api` client (the same client the extension uses in production).

## Architecture

```
Test code  →  TypeScriptDirectClient  →  @posit-dev/connect-api  →  Mock Connect server (Node.js)
                                                                      POST /__api__/v1/content
                                                                      (canned Connect response)
```

One server is involved:

- **Mock Connect server** — From `@posit-dev/mock-connect` (`test/mock-connect/`). A Node.js HTTP server that simulates Connect's API endpoints with canned JSON responses and captures all incoming requests for assertion.

Tests construct a `TypeScriptDirectClient` pointed at the mock. The client dispatches `call(method, params)` to the corresponding method on the shared `@posit-dev/connect-api` client, which issues real HTTP requests to the mock. Captured requests and responses flow back to the test for assertion.

The mock exposes control endpoints for tests:

- `GET /__test__/requests` — Read all captured requests
- `DELETE /__test__/requests` — Clear captured requests
- `POST /__test__/response-override` — Set a response override
- `DELETE /__test__/response-overrides` — Clear all response overrides

## What's tested

All 18 entries in the `Method` constant have corresponding test files, mock routes, and fixtures.

| Method                     | Connect Path                                        |
| -------------------------- | --------------------------------------------------- |
| `TestAuthentication`       | `GET /__api__/v1/user`                              |
| `GetCurrentUser`           | `GET /__api__/v1/user`                              |
| `ContentDetails`           | `GET /__api__/v1/content/:id`                       |
| `CreateDeployment`         | `POST /__api__/v1/content`                          |
| `UpdateDeployment`         | `PATCH /__api__/v1/content/:id`                     |
| `GetEnvVars`               | `GET /__api__/v1/content/:id/environment`           |
| `SetEnvVars`               | `PATCH /__api__/v1/content/:id/environment`         |
| `GetVanityURL`             | `GET /__api__/v1/content/:id/vanity`                |
| `SetVanityURL`             | `PUT /__api__/v1/content/:id/vanity`                |
| `UploadBundle`             | `POST /__api__/v1/content/:id/bundles`              |
| `UploadBundleWithMetadata` | `POST /__api__/v1/content/:id/bundles` (multipart)  |
| `DeployBundle`             | `POST /__api__/v1/content/:id/deploy`               |
| `WaitForTask`              | `GET /__api__/v1/tasks/:id?first=N`                 |
| `ValidateDeployment`       | `GET /content/:id/`                                 |
| `GetIntegrations`          | `GET /__api__/v1/oauth/integrations`                |
| `GetSettings`              | 7 endpoints (see below)                             |
| `LatestBundleID`           | `GET /__api__/v1/content/:id`                       |
| `DownloadBundle`           | `GET /__api__/v1/content/:id/bundles/:bid/download` |

`GetSettings` calls 7 endpoints in sequence: `/__api__/v1/user`, `/__api__/server_settings`, `/__api__/server_settings/applications`, `/__api__/server_settings/scheduler[/{appMode}]`, `/__api__/v1/server_settings/python`, `/__api__/v1/server_settings/r`, `/__api__/v1/server_settings/quarto`.

Each test validates both:

- **Request correctness** — method, path, `Authorization: Key <apiKey>` header
- **Response parsing** — Publisher correctly transforms Connect's DTO into its internal types

## Client

`TypeScriptDirectClient` (`src/clients/ts-direct-client.ts`) implements the `ConnectContractClient` interface. It wraps the shared `@posit-dev/connect-api` package and dispatches `call(method, params?)` to the corresponding SDK method. The `connectUrl` and `apiKey` are injected at construction time, so tests only pass method-specific params. Method names are typed via the `Method` constant and `MethodName` type exported from `src/client.ts` (e.g. `Method.CreateDeployment` instead of a raw string).

## Running

```bash
# Run Connect contract tests
just test-connect-contracts

# Or directly
cd test/connect-api-contracts && npm test

# Update snapshots (currently only one inline snapshot in authentication.test.ts)
cd test/connect-api-contracts && npm run test:update

# Validate mock server and fixtures against the Connect OpenAPI spec
just validate-fixtures
```

## Adding tests

1. Add a new entry to the `Method` constant in `src/client.ts` and dispatch it inside the `dispatch()` switch in `TypeScriptDirectClient` (`src/clients/ts-direct-client.ts`)
2. Add a route handler in `@posit-dev/mock-connect` (`test/mock-connect/src/mock-connect-server.ts`) with a canned response fixture
3. Create a test file in `src/endpoints/` using `setupContractTest()`:

```ts
import { describe, it, expect } from "vitest";
import { setupContractTest } from "../helpers";
import { Method } from "../client";

describe("NewMethod", () => {
  const { client } = setupContractTest();

  it("sends correct request", async () => {
    const result = await client.call(Method.NewMethod, { contentId: "abc" });
    expect(result.capturedRequest!.method).toBe("GET");
  });
});
```

4. Add a fixture file in `test/mock-connect/fixtures/connect-responses/`
5. Add a fixture mapping in `test/mock-connect/src/validation/fixture-map.ts` for OpenAPI validation

## Project structure

- `src/client.ts` — `Method` constants, `MethodName` type, and `ConnectContractClient` interface
- `src/clients/ts-direct-client.ts` — `TypeScriptDirectClient` implementation wrapping `@posit-dev/connect-api`
- `src/helpers.ts` — `setupContractTest()` helper for test setup/teardown
- `src/endpoints/` — One test file per `Method` entry
- `src/fixtures/workspace/` — Minimal project files (used by GetSettings for config)
