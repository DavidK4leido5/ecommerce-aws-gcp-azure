import { Controller, Get, Res } from '@nestjs/common';
import { CatalogService } from './catalog.service';

interface JsonResponse {
  setHeader(name: string, value: string): unknown;
}

@Controller()
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get('/api/products')
  async listProducts(@Res({ passthrough: true }) response: JsonResponse): Promise<string> {
    // The service returns a pre-serialized JSON body; set the header res.json() would send.
    const body = await this.catalog.listProductsJson();
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    return body;
  }
}
