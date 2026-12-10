import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpStatus } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { TransactionHost } from '@nestjs-cls/transactional';
import type { TransactionalAdapterTypeOrm } from '@nestjs-cls/transactional-adapter-typeorm';
import { ProductController } from '../../../../src/inventory/product.controller.js';
import { ProductEventNameEnum } from '../../../../src/inventory/entities/productEvent.entity.js';
import type { CreateProductDto } from '../../../../src/inventory/dto/createProduct.dto.js';
import { productsClient } from '../../../shared/clients/products.client.js';
import { createTestSuite } from '../../../shared/testing/test-suite.js';
import { isolateInTransaction } from '../../../shared/utils/isolateInTransaction.js';
import {
  expectProductInDB,
  readProductEventHistory,
} from '../../../shared/testing/expectations.js';
import { ProductDtoBuilder } from '../../../shared/fixtures/builders/inventory/dto/productDto.builder.js';
import { ProductEntityBuilder } from '../../../shared/fixtures/builders/inventory/entities/productEntity.builder.js';

const testApp = createTestSuite({ freezeDate: '2000-01-03T00:00:00.000Z' });

let app: NestFastifyApplication;
let txHost: TransactionHost<TransactionalAdapterTypeOrm>;
let now: Date;

describe.concurrent(ProductController.name, () => {
  beforeAll(async () => {
    ({ app, txHost, now } = await testApp.context());
  });

  afterAll(async () => {
    await testApp.teardown();
  });

  describe.concurrent(ProductController.prototype.create.name, () => {
    it.concurrent(
      'creates a product and records a PRODUCT_WAS_CREATED event',
      async () => {
        await isolateInTransaction(async () => {
          const requestBody = {
            name: 'Desk lamp',
            description: 'Adjustable reading lamp',
            quantity: 3,
          } satisfies CreateProductDto;

          const { body } = await productsClient(app)
            .create(requestBody)
            .expectStatus(HttpStatus.CREATED);

          const id = body.id;
          const timestamp = now.toISOString();
          const expectedResponse = ProductDtoBuilder.defaultAll().with({
            ...requestBody,
            id,
            createdAt: timestamp,
            updatedAt: timestamp,
            removedAt: null,
          }).result;
          const expectedEntity = ProductEntityBuilder.defaultAll().with({
            ...requestBody,
            id,
            createdAt: now,
            updatedAt: now,
            removedAt: null,
          }).result;

          expect(body).toStrictEqual(expectedResponse);
          await expectProductInDB({ txHost, id }).toStrictEqual(expectedEntity);
          expect(
            await readProductEventHistory({ txHost, aggregateId: id }),
          ).toStrictEqual([
            {
              eventName: ProductEventNameEnum.PRODUCT_WAS_CREATED,
              aggregateId: id,
              createdAt: now,
              value: expectedResponse,
            },
          ]);
        }, txHost);
      },
    );

    it.concurrent('rejects a quantity below the request minimum', async () => {
      await isolateInTransaction(async () => {
        const response = await app.inject({
          method: 'POST',
          url: '/products/create',
          payload: {
            name: 'Desk lamp',
            description: 'Reading lamp',
            quantity: 0,
          },
        });

        expect(response.statusCode).toBe(HttpStatus.BAD_REQUEST);
        expect(response.json()).toMatchObject({
          message: ['quantity must not be less than 1'],
        });
      }, txHost);
    });
  });
});
