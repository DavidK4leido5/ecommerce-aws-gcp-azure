import { Controller, Get, Res } from '@nestjs/common';
import { MetricsService } from './metrics.service';

interface MetricsResponse {
  setHeader(name: string, value: string): void;
  send(body: string): void;
}

@Controller()
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get('/metrics')
  async getMetrics(@Res() response: MetricsResponse): Promise<void> {
    response.setHeader('Content-Type', this.metrics.contentType);
    response.send(await this.metrics.render());
  }
}
