import { Injectable } from '@nestjs/common';
import { ModelDeployments } from '../../models/application/model-deployments.js';
import type { CatalogModel, ModelCatalog } from '../application/model-catalog.js';

/** The harness's catalog, answered by the models context. */
@Injectable()
export class ModelDeploymentsCatalog implements ModelCatalog {
  constructor(private readonly models: ModelDeployments) {}

  require(tenantId: string, id: string): Promise<CatalogModel> {
    return this.models.require(tenantId, id);
  }
}
