import { Module } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { CATALOG_REPOSITORY, DrizzleCatalogRepository } from './catalog.repository';
import { CATALOG_LOOKUP, CatalogService } from './catalog.service';

@Module({
  controllers: [CatalogController],
  providers: [
    { provide: CATALOG_REPOSITORY, useClass: DrizzleCatalogRepository },
    CatalogService,
    { provide: CATALOG_LOOKUP, useExisting: CatalogService },
  ],
  exports: [CatalogService, CATALOG_LOOKUP],
})
export class CatalogModule {}
