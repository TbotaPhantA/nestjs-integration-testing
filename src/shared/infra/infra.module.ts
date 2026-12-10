import { DynamicModule, Module } from '@nestjs/common';
import { getDataSourceToken, TypeOrmModule } from '@nestjs/typeorm';
import type { DataSourceOptions } from 'typeorm';
import { ClsModule } from 'nestjs-cls';
import { ClsPluginTransactional } from '@nestjs-cls/transactional';
import { TransactionalAdapterTypeOrm } from '@nestjs-cls/transactional-adapter-typeorm';

import { config } from './config/config.js';
import { ProductEntity } from '../../inventory/entities/product.entity.js';
import { ProductEventEntity } from '../../inventory/entities/productEvent.entity.js';

export function getDatabaseOptions() {
  return {
    type: 'postgres',
    host: config.db.host,
    port: config.db.port,
    username: config.db.username,
    password: config.db.password,
    database: config.db.name,
    entities: [ProductEntity, ProductEventEntity],
    synchronize: config.db.synchronize,
    poolSize: config.db.poolSize,
  } satisfies DataSourceOptions;
}

const typeOrmModule = TypeOrmModule.forRoot(getDatabaseOptions());

const clsModule = ClsModule.forRoot({
  global: true,
  middleware: {
    mount: true,
  },
  plugins: [
    new ClsPluginTransactional({
      imports: [TypeOrmModule],
      adapter: new TransactionalAdapterTypeOrm({
        dataSourceToken: getDataSourceToken(),
      }),
    }),
  ],
});

const infraModules: DynamicModule[] = [typeOrmModule, clsModule];

@Module({
  imports: infraModules,
  exports: infraModules,
})
export class InfraModule {}
