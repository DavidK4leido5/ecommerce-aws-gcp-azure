import { Global, Module } from '@nestjs/common';
import { DatabaseConnection } from './client';

@Global()
@Module({
  providers: [DatabaseConnection],
  exports: [DatabaseConnection],
})
export class DatabaseModule {}
