import { Controller, Get, Query } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import {
  OpsLogsResponse,
  OpsMetricsResponse,
  OpsOverview,
  parseLogLines,
  parseLogsService,
  parseWindowMinutes,
} from './ops.mappers';
import { OpsService } from './ops.service';

/**
 * Read-only ops endpoints for the /ops dashboard. Only whitelisted query
 * parameters are accepted; no arbitrary namespace, pod, path or PromQL input.
 */
@Controller('api/ops')
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  @Get('overview')
  overview(): Promise<OpsOverview> {
    return this.ops.overview();
  }

  @Get('metrics')
  metrics(@Query('window') window?: unknown): Promise<OpsMetricsResponse> {
    return this.ops.metrics(parseWindowMinutes(window));
  }

  @Get('logs')
  logs(@Query('service') service?: unknown, @Query('lines') lines?: unknown): Promise<OpsLogsResponse> {
    const parsedService = parseLogsService(service);
    if (parsedService === null) {
      throw new ApiError(400, 'BAD_REQUEST', 'Invalid service. Use one of: gateway, inventory, payments.');
    }
    return this.ops.logs(parsedService, parseLogLines(lines));
  }
}
