# Fast & efficient integration testing in NestJS

Integration tests should exercise the real HTTP layer, the real DI graph, real SQL, and real event writes. Booting an app for every case and resetting the database between cases adds overhead.

This reference shows a different approach: **one app per test file, in-process HTTP, a real Postgres, and a transaction that rolls back after every mutating test**. No mocks, no truncation.

## Boot once per file

`createTestSuite` lazily boots the app the first time `context()` is called and reuses it for the whole file. Each running integration file has its own app and connection pool. The harness owns the pool so it can also close it after partial startup.

```ts
const testApp = createTestSuite({
  freezeDate: '2000-01-02T00:00:00.000Z',
  poolSize: 10,
});

let app, txHost, now;

beforeAll(async () => {
  ({ app, txHost, now } = await testApp.context());
});

afterAll(async () => {
  await testApp.teardown();
});
```

See `test/shared/testing/test-suite.ts`.

## In-process HTTP

Requests go through Fastify's `app.inject()` without opening a listening socket. They still exercise routing, validation, controllers, services, and repositories. The global validation pipe is registered in `AppModule`, so production and the integration app use the same request validation.

The suite exposes a typed `app` facade with endpoint methods that hide the route details and parse success bodies into DTOs:

```ts
const { body } = await app
  .findById(id)
  .expectStatus(HttpStatus.OK);

expect(body).toStrictEqual(expectedResponse);
```

Use `app.inject(...)` for raw requests, for example to send an invalid DTO. The harness composes endpoint groups once per suite; see `test/shared/clients/products.client.ts` for the product routes.

## Rollback instead of cleanup

This is the core trick. Every mutating test runs inside a database transaction that is never committed:

```ts
export async function isolateInTransaction(callback, txHost) {
  const ROLLBACK = Symbol('ROLLBACK');

  try {
    await txHost.withTransaction(async () => {
      await callback();
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
}
```

Repositories that participate in rollback must read and write through `txHost.tx`. Service methods use `@Transactional(Propagation.Nested)`, which uses a savepoint when the outer test transaction is active. Await all work inside the rollback callback. Writes that use a separate connection do not participate in this transaction.

No `TRUNCATE`, no re-seeding, no ordering dependencies.

See `test/shared/utils/isolateInTransaction.ts`.

## Deterministic fixtures

The named baseline fixtures are committed seed rows. Their IDs are derived from the fixture name, so the seed runner and the tests agree without a registry:

```ts
const { id } = ProductEntityBuilder[ProductFixtureNames.DEFAULT_PRODUCT].result;
const expectedResponse = ProductDtoBuilder.defaultAll().with({ id }).result;
```

Fixture defaults provide the baseline. Keep corresponding fields aligned across related entity and DTO fixtures, and override only the fixture ID and fields the scenario changes. Builders return fresh instances.

- Seed runner: `seeds/seed-runner.ts` (upserts rows back to fixture defaults).
- Entity and DTO builders: `test/shared/fixtures/builders/`.
- `make seeds-up` restores the declared rows. It does not remove unrelated rows or reset event history.

## Frozen time

`freezeDate` fakes only `Date`, and tests derive expected timestamps from `now`:

```ts
const expected = ProductDtoBuilder.defaultAll().with({
  updatedAt: now.toISOString(),
}).result;
```

When a test updates a seeded row, freeze at an instant **distinct** from the fixture's timestamp, otherwise TypeORM may regenerate the update date as real time.

## Concurrency and pool sizing

Mark suites and tests with `.concurrent`:

```ts
describe.concurrent(ProductController.name, () => {
  it.concurrent('returns the seeded product', async () => { /* ... */ });
});
```

Each concurrent write test holds one pooled connection until its rollback completes. Read-only tests use a connection only while querying. Vitest's file workers and case concurrency control how much work is scheduled; `DB_POOL_SIZE` and the optional per-file `poolSize` control connections. PostgreSQL can serialize concurrent writes to the same seed row even without explicit locks.

## Putting it together

The [create spec](test/integration/inventory/products-controller/create.integration-spec.ts) is the example to copy. A condensed version:

```ts
it.concurrent('creates a product and records an event', async () => {
  await isolateInTransaction(async () => {
    const requestBody = {
      name: 'Desk lamp',
      description: 'Adjustable reading lamp',
      quantity: 3,
    } satisfies CreateProductDto;

    const { body } = await app
      .create(requestBody)
      .expectStatus(HttpStatus.CREATED);

    const { id } = body;
    const timestamp = now.toISOString();
    const expectedResponse = ProductDtoBuilder.defaultAll().with({
      ...requestBody, id, createdAt: timestamp, updatedAt: timestamp, removedAt: null,
    }).result;
    const expectedEntity = ProductEntityBuilder.defaultAll().with({
      ...requestBody, id, createdAt: now, updatedAt: now, removedAt: null,
    }).result;

    expect(body).toStrictEqual(expectedResponse);
    await expectProductInDB({ txHost, id }).toStrictEqual(expectedEntity);
    await expectEventHistory({ txHost, aggregateId: id }).toStrictEqual([
      {
        eventName: ProductEventNameEnum.PRODUCT_WAS_CREATED,
        aggregateId: id,
        createdAt: now,
        value: expectedResponse,
      },
    ]);
  }, txHost);
});
```

DB assertions read through `txHost.tx`, so they see the uncommitted writes. `expectEventHistory` compares the complete ordered list and ignores generated message IDs. The default product seed has no events, so the write specs expect `[expectedEvent]` and the no-op spec expects `[]`. See `test/shared/testing/expectations.ts`.

## Read-only vs mutating tests

- **Read-only** tests assert against committed seed rows and need no transaction.
- **Mutating** tests wrap their body in `isolateInTransaction(..., txHost)`.

## Rules of thumb

- Always read and write through `txHost.tx`, never a separate `DataSource`.
- Never commit a test transaction; throw the rollback sentinel.
- Freeze at an instant distinct from the fixture when updating a seeded row.
- Raise the pool per file with `poolSize`; don't inflate the global setting.
- Import with `.js` extensions (ESM + `nodenext`).
- PostgreSQL sequence values are not rolled back; don't assert gapless generated IDs.
- Don't share mutable in-memory state across concurrent tests.

## Running the tests

```bash
make local-infra-up                          # Postgres + migrations + seeds
make test-int                                # all integration tests
make test-int FILES="test/integration/inventory/products-controller/products.integration-spec.ts"
npm test                                     # unit tests only
```

`make test-int` loads `.env` via `--env-file`. Use a disposable Postgres instance and set `DB_NAME` to `nestjs-integration-testing` or `nestjs-integration-testing-<suffix>` (lowercase letters, digits, and hyphen-separated segments). Leave `DB_SYNCHRONIZE` disabled and use migrations to set up the schema. The name check catches accidental configuration; use credentials scoped to the test environment to keep it separate from other databases.

## Limitations

This approach is tailored to Postgres + TypeORM + `nestjs-cls`. Writes must go through the transactional host, and a few true end-to-end tests are still worth keeping for concerns that cannot run inside a transaction.
