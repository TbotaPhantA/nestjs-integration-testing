import { Module, ValidationPipe } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { InfraModule } from './shared/infra/infra.module.js';
import { InventoryModule } from './inventory/inventory.module.js';

@Module({
  imports: [InfraModule, InventoryModule],
  providers: [
    {
      provide: APP_PIPE,
      useFactory: () => new ValidationPipe({ whitelist: true }),
    },
  ],
})
export class AppModule {}
