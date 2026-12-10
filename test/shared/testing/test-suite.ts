import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { TransactionalAdapterTypeOrm } from '@nestjs-cls/transactional-adapter-typeorm';
import { TransactionHost } from '@nestjs-cls/transactional';
import { getDataSourceToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { vi } from 'vitest';
import { productEndpoints } from '../clients/products.client.js';
import { assertIntegrationDatabase } from './integration-database.js';

function createTestApp(nestApp: NestFastifyApplication) {
  const inject = nestApp.inject.bind(nestApp);
  return { inject, ...productEndpoints(inject) };
}

export type TestApp = ReturnType<typeof createTestApp>;

export interface TestAppContext {
  app: TestApp;
  txHost: TransactionHost<TransactionalAdapterTypeOrm>;
  now: Date;
}

export interface TestAppOptions {
  freezeDate?: string;
  poolSize?: number;
}

export interface TestSuite {
  context: () => Promise<TestAppContext>;
  teardown: () => Promise<void>;
}

export function createTestSuite(options: TestAppOptions = {}): TestSuite {
  let bootPromise: Promise<TestAppContext> | undefined;
  let teardownPromise: Promise<void> | undefined;
  let resource: NestFastifyApplication | TestingModule | undefined;
  let dataSource: DataSource | undefined;
  let ownsClock = false;

  async function close() {
    const errors: unknown[] = [];
    try {
      await resource?.close();
    } catch (error) {
      errors.push(error);
    }
    resource = undefined;

    try {
      // Nest normally closes the pool. If module compilation or shutdown failed,
      // the harness still owns the data source and can close it directly.
      if (dataSource?.isInitialized) await dataSource.destroy();
    } catch (error) {
      errors.push(error);
    } finally {
      dataSource = undefined;
      if (ownsClock) {
        ownsClock = false;
        vi.useRealTimers();
      }
    }

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, 'Integration shutdown failed.');
  }

  return {
    async context() {
      if (teardownPromise) throw new Error('Integration suite is closed.');
      return (bootPromise ??= boot());
    },

    teardown() {
      return (teardownPromise ??= dispose());
    },
  };

  async function dispose() {
    // Startup reports its own failure and cleans up before rejecting.
    await bootPromise?.then(undefined, () => undefined);
    await close();
  }

  async function boot(): Promise<TestAppContext> {
    try {
      assertIntegrationDatabase();
      const { AppModule } = await import('../../../src/app.module.js');
      const { getDatabaseOptions } =
        await import('../../../src/shared/infra/infra.module.js');
      const databaseOptions = getDatabaseOptions();
      assertIntegrationDatabase(
        databaseOptions.database,
        databaseOptions.synchronize,
      );
      const poolSize = options.poolSize ?? databaseOptions.poolSize;
      if (!poolSize || !Number.isSafeInteger(poolSize) || poolSize < 1) {
        throw new Error('Integration pool size must be a positive integer.');
      }

      const now =
        options.freezeDate === undefined
          ? new Date()
          : new Date(options.freezeDate);
      if (!Number.isFinite(now.getTime())) {
        throw new Error('Integration freezeDate must be a valid date.');
      }
      if (options.freezeDate !== undefined) {
        if (vi.isFakeTimers()) {
          throw new Error(
            'Integration suite requires ownership of fake timers.',
          );
        }
        vi.useFakeTimers({ toFake: ['Date'] });
        ownsClock = true;
        vi.setSystemTime(now);
      }

      dataSource = new DataSource({
        ...databaseOptions,
        poolSize,
        synchronize: false,
        connectTimeoutMS: 2000,
        extra: { lock_timeout: 3000, statement_timeout: 4000 },
      });
      await dataSource.initialize();

      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(getDataSourceToken())
        .useValue(dataSource)
        .compile();
      resource = moduleRef;

      const nestApp = moduleRef.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
      );
      resource = nestApp;
      await nestApp.init();
      await nestApp.getHttpAdapter().getInstance().ready();

      const txHost = nestApp.get(TransactionHost<TransactionalAdapterTypeOrm>);
      return { app: createTestApp(nestApp), txHost, now };
    } catch (error) {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Integration startup and cleanup failed.',
        );
      }
      throw error;
    }
  }
}
