import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpStatus } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { TransactionHost } from '@nestjs-cls/transactional';
import type { TransactionalAdapterTypeOrm } from '@nestjs-cls/transactional-adapter-typeorm';
import { ProductController } from '../../../../src/inventory/product.controller.js';
import { ProductEventNameEnum } from '../../../../src/inventory/entities/productEvent.entity.js';
import type { ProductEntity } from '../../../../src/inventory/entities/product.entity.js';
import type { ProductResponseDto } from '../../../../src/inventory/dto/productResponseDto.js';
import { productsClient } from '../../../shared/clients/products.client.js';
import { createTestSuite } from '../../../shared/testing/test-suite.js';
import { isolateInTransaction } from '../../../shared/utils/isolateInTransaction.js';
import {
  expectProductInDB,
  readProductEventHistory,
} from '../../../shared/testing/expectations.js';
import { ProductDtoBuilder } from '../../../shared/fixtures/builders/inventory/dto/productDto.builder.js';
import {
  ProductEntityBuilder,
  ProductFixtureNames,
} from '../../../shared/fixtures/builders/inventory/entities/productEntity.builder.js';
import { ReDescribeProductDtoBuilder } from '../../../shared/fixtures/builders/inventory/dto/reDescribeProductDto.builder.js';
import { ChangeQuantityDtoBuilder } from '../../../shared/fixtures/builders/inventory/dto/changeQuantityDto.builder.js';
import { ErrorResponseBodyBuilder } from '../../../shared/fixtures/builders/inventory/dto/errorResponseBody.builder.js';

const testApp = createTestSuite({
  freezeDate: '2000-01-02T00:00:00.000Z',
  poolSize: 10,
});

let app: NestFastifyApplication;
let txHost: TransactionHost<TransactionalAdapterTypeOrm>;
let now: Date;

const ABSENT_PRODUCT_ID = '9999889999';
const seededProduct = () =>
  ProductEntityBuilder[ProductFixtureNames.DEFAULT_PRODUCT].result;

function expectedProductResponse(product: ProductEntity): ProductResponseDto {
  return ProductDtoBuilder.defaultAll().with({
    id: product.id,
    name: product.name,
    description: product.description,
    quantity: product.quantity,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
    removedAt: product.removedAt?.toISOString() ?? null,
  }).result;
}

describe.concurrent(ProductController.name, () => {
  beforeAll(async () => {
    ({ app, txHost, now } = await testApp.context());
  });

  afterAll(async () => {
    await testApp.teardown();
  });

  describe.concurrent(ProductController.prototype.findById.name, () => {
    it.concurrent('returns the seeded product by id', async () => {
      const baseline = seededProduct();

      const { body } = await productsClient(app)
        .findById(baseline.id)
        .expectStatus(HttpStatus.OK);
      expect(body).toStrictEqual(expectedProductResponse(baseline));
    });

    describe.concurrent('unhappy path', () => {
      it.concurrent(
        'returns Bad Request when the product does not exist',
        async () => {
          const nonExistentProductId = ABSENT_PRODUCT_ID;
          const expectedErrorBody = ErrorResponseBodyBuilder.defaultAll().with({
            statusCode: HttpStatus.BAD_REQUEST,
            message: `Product ${nonExistentProductId} not found!`,
          }).result;

          const { body } = await productsClient(app)
            .findById(nonExistentProductId)
            .expectStatus(HttpStatus.BAD_REQUEST);
          expect(body).toStrictEqual(expectedErrorBody);
        },
      );
    });
  });

  describe.concurrent(ProductController.prototype.reDescribe.name, () => {
    it.concurrent('should successfully redescribe a product', async () => {
      await isolateInTransaction(async () => {
        const baseline = seededProduct();
        const { id } = baseline;
        const eventContext = { txHost, aggregateId: id };
        const history = await readProductEventHistory(eventContext);
        const changes = {
          name: 'name2',
          description: 'description2',
        };
        const requestBody = ReDescribeProductDtoBuilder.defaultAll().with({
          ...changes,
          productId: id,
        }).result;
        const expectedEntity = ProductEntityBuilder.defaultAll().with({
          ...baseline,
          ...changes,
          updatedAt: now,
        }).result;
        const expectedResponse = expectedProductResponse(expectedEntity);
        const expectedEvent = {
          aggregateId: id,
          eventName: ProductEventNameEnum.PRODUCT_WAS_RE_DESCRIBED,
          createdAt: now,
          value: expectedResponse,
        };

        const { body } = await productsClient(app)
          .reDescribe(requestBody)
          .expectStatus(HttpStatus.OK);

        expect(body).toStrictEqual(expectedResponse);
        await expectProductInDB({ txHost, id }).toStrictEqual(expectedEntity);
        expect(await readProductEventHistory(eventContext)).toStrictEqual([
          ...history,
          expectedEvent,
        ]);
      }, txHost);
    });

    describe.concurrent('unhappy path', () => {
      it.concurrent(
        'returns Bad Request when the product does not exist',
        async () => {
          await isolateInTransaction(async () => {
            const nonExistentProductId = ABSENT_PRODUCT_ID;
            const requestBody = ReDescribeProductDtoBuilder.defaultAll().with({
              productId: nonExistentProductId,
            }).result;
            const expectedErrorBody =
              ErrorResponseBodyBuilder.defaultAll().with({
                statusCode: HttpStatus.BAD_REQUEST,
                message: `Product ${nonExistentProductId} not found!`,
              }).result;

            const { body } = await productsClient(app)
              .reDescribe(requestBody)
              .expectStatus(HttpStatus.BAD_REQUEST);
            expect(body).toStrictEqual(expectedErrorBody);
          }, txHost);
        },
      );
    });
  });

  describe.concurrent(ProductController.prototype.changeQuantity.name, () => {
    it.concurrent(
      'setting the current quantity leaves the row and event history unchanged',
      async () => {
        await isolateInTransaction(async () => {
          const baseline = seededProduct();
          const { id, quantity } = baseline;
          const eventContext = { txHost, aggregateId: id };
          const history = await readProductEventHistory(eventContext);

          const { body } = await productsClient(app)
            .changeQuantity({ productId: id, quantity })
            .expectStatus(HttpStatus.OK);

          expect(body).toStrictEqual(expectedProductResponse(baseline));
          await expectProductInDB({ txHost, id }).toStrictEqual(baseline);
          expect(await readProductEventHistory(eventContext)).toStrictEqual(
            history,
          );
        }, txHost);
      },
    );

    const testCases = [
      {
        name: 'records a quantity increase',
        quantity: 100,
        expectedEventName: ProductEventNameEnum.PRODUCT_QUANTITY_WAS_INCREASED,
      },
      {
        name: 'records a quantity reduction',
        quantity: 1,
        expectedEventName: ProductEventNameEnum.PRODUCT_QUANTITY_WAS_REDUCED,
      },
    ];

    it.concurrent.each(testCases)(
      '$name (to $quantity)',
      async ({ quantity, expectedEventName }) => {
        await isolateInTransaction(async () => {
          const baseline = seededProduct();
          const { id } = baseline;
          const eventContext = { txHost, aggregateId: id };
          const history = await readProductEventHistory(eventContext);

          const expectedEntity = ProductEntityBuilder.defaultAll().with({
            ...baseline,
            quantity,
            updatedAt: now,
          }).result;
          const expectedResponse = expectedProductResponse(expectedEntity);
          const expectedEvent = {
            aggregateId: id,
            eventName: expectedEventName,
            createdAt: now,
            value: expectedResponse,
          };

          const { body } = await productsClient(app)
            .changeQuantity({ productId: id, quantity })
            .expectStatus(HttpStatus.OK);

          expect(body).toStrictEqual(expectedResponse);
          await expectProductInDB({ txHost, id }).toStrictEqual(expectedEntity);
          expect(await readProductEventHistory(eventContext)).toStrictEqual([
            ...history,
            expectedEvent,
          ]);
        }, txHost);
      },
    );

    describe.concurrent('unhappy path', () => {
      it.concurrent(
        'returns Bad Request when the product does not exist',
        async () => {
          await isolateInTransaction(async () => {
            const nonExistentProductId = ABSENT_PRODUCT_ID;
            const requestBody = ChangeQuantityDtoBuilder.defaultAll().with({
              productId: nonExistentProductId,
            }).result;
            const expectedErrorBody =
              ErrorResponseBodyBuilder.defaultAll().with({
                statusCode: HttpStatus.BAD_REQUEST,
                message: `Product ${nonExistentProductId} not found!`,
              }).result;

            const { body } = await productsClient(app)
              .changeQuantity(requestBody)
              .expectStatus(HttpStatus.BAD_REQUEST);
            expect(body).toStrictEqual(expectedErrorBody);
          }, txHost);
        },
      );
    });
  });

  describe.concurrent(ProductController.prototype.delete.name, () => {
    it.concurrent('should successfully delete a product', async () => {
      await isolateInTransaction(async () => {
        const baseline = seededProduct();
        const { id } = baseline;
        const eventContext = { txHost, aggregateId: id };
        const history = await readProductEventHistory(eventContext);

        const expectedEntity = ProductEntityBuilder.defaultAll().with({
          ...baseline,
          updatedAt: now,
          removedAt: now,
        }).result;
        const expectedResponse = expectedProductResponse(expectedEntity);
        const expectedEvent = {
          aggregateId: id,
          eventName: ProductEventNameEnum.PRODUCT_WAS_DELETED,
          createdAt: now,
          value: expectedResponse,
        };

        const { body } = await productsClient(app)
          .delete(id)
          .expectStatus(HttpStatus.OK);

        expect(body).toStrictEqual(expectedResponse);
        await expectProductInDB({ txHost, id }).toStrictEqual(expectedEntity);
        expect(await readProductEventHistory(eventContext)).toStrictEqual([
          ...history,
          expectedEvent,
        ]);
      }, txHost);
    });

    describe.concurrent('unhappy path', () => {
      it.concurrent(
        'returns Bad Request when the product does not exist',
        async () => {
          await isolateInTransaction(async () => {
            const nonExistentProductId = ABSENT_PRODUCT_ID;
            const expectedErrorBody =
              ErrorResponseBodyBuilder.defaultAll().with({
                statusCode: HttpStatus.BAD_REQUEST,
                message: `Product ${nonExistentProductId} not found!`,
              }).result;

            const { body } = await productsClient(app)
              .delete(nonExistentProductId)
              .expectStatus(HttpStatus.BAD_REQUEST);
            expect(body).toStrictEqual(expectedErrorBody);
          }, txHost);
        },
      );
    });
  });
});
