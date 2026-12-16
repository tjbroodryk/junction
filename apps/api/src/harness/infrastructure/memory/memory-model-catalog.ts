import { NotFound } from '../../../kernel/index.js';
import type { CatalogModel, ModelCatalog } from '../../application/model-catalog.js';

export class MemoryModelCatalog implements ModelCatalog {
  private readonly models = new Map<string, CatalogModel>();

  constructor(models: (Partial<CatalogModel> & { tenantId?: string })[] = []) {
    for (const model of models) this.add(model);
  }

  /** A platform model, or with `tenantId` that tenant's own. */
  add(model: Partial<CatalogModel> & { id?: string; tenantId?: string }): void {
    const { tenantId, ...rest } = model;
    const id = rest.id ?? 'synthetic-fast';
    this.models.set(tenantId ? `${tenantId}/${id}` : id, {
      id,
      owner: tenantId ? 'tenant' : 'platform',
      provider: 'synthetic',
      externalModelId: id,
      displayName: id,
      capabilities: { tools: true, images: true, reasoning: false, system: true },
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      inputCostPerMTok: 0,
      outputCostPerMTok: 0,
      credential: null,
      synthetic: true,
      deprecated: false,
      ...rest,
    });
  }

  async require(tenantId: string, id: string): Promise<CatalogModel> {
    const found = this.models.get(`${tenantId}/${id}`) ?? this.models.get(id);
    if (!found) throw new NotFound('model', id);
    return found;
  }
}
