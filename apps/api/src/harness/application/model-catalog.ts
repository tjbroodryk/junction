import type { ModelInfo } from '@junction/shared/v1';

export type CatalogModel = ModelInfo;

/** What the harness asks about a model: does this tenant have one by that id, and what is it. */
export interface ModelCatalog {
  /** The tenant's own model of that id, else the platform's. */
  require(tenantId: string, id: string): Promise<CatalogModel>;
}

export const MODEL_CATALOG = Symbol('ModelCatalog');
