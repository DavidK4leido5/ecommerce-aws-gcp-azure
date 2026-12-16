import { Controller, Get, Res } from '@nestjs/common';
import { renderMetrics } from './metrics';

/** Minimal structural view of the Express response used by GET /metrics. */
interface MetricsResponse {
  setHeader(name: string, value: string): void;
  send(body: string): void;
}

@Controller()
export class HealthController {
  @Get('healthz')
  healthz(): { status: 'ok'; service: 'inventory' } {
    return { status: 'ok', service: 'inventory' };
  }

  @Get('metrics')
  async metrics(@Res() response: MetricsResponse): Promise<void> {
    const { contentType, body } = await renderMetrics();
    response.setHeader('Content-Type', contentType);
    response.send(body);
  }
}
