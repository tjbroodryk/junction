import { Controller, Get, Inject } from '@nestjs/common';
import type { NamedPlugin } from '@junction/shared/v1';
import { RequireAccess } from '../../tenancy/interface/access.decorator.js';
import { PLUGIN_REGISTRY, type PluginRegistry } from '../application/plugin-registry.js';

/**
 * The plugins this install defines, which a run opts into by name. Defined in
 * config, so read-only here. Read with `model:read`: like the models, a
 * catalog of what a definition may name.
 */
@Controller('plugins')
export class PluginsController {
  constructor(@Inject(PLUGIN_REGISTRY) private readonly plugins: PluginRegistry) {}

  @Get()
  @RequireAccess('tenant')
  list(): NamedPlugin[] {
    return this.plugins.list();
  }
}
