import { Controller, Get } from '@nestjs/common';
import { CatalogService, ProductWithStock } from './catalog.service';

@Controller()
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get('/api/products')
  async listProducts(): Promise<{ products: ProductWithStock[] }> {
    return { products: await this.catalog.listProductsWithStock() };
  }
}
