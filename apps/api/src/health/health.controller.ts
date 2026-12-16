import { Controller, Get } from '@nestjs/common';
import type { HealthStatus } from '@junction/shared/v1';
import { SERVICE_NAME } from '../config.js';
import { RequireAccess } from '../tenancy/interface/access.decorator.js';

const startedAt = Date.now();

@Controller('health')
export class HealthController {
  @Get()
  @RequireAccess('public')
  health(): HealthStatus {
    return {
      status: 'ok',
      service: SERVICE_NAME,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      timestamp: new Date().toISOString(),
    };
  }
}
