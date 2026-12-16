import { Inject, Injectable } from '@nestjs/common';
import type { ModelInfo, PutDeploymentBody } from '@junction/shared/v1';
import { InvariantViolation, NotFound } from '../../kernel/index.js';
import { defaultExternalModelId, deploymentInfo, deploymentProblems, supportedInfo, type ModelDeploymentRecord } from '../domain/deployments.js';
import { SUPPORTED_MODELS, supportedModel } from '../domain/supported-models.js';
import { MODEL_DEPLOYMENT_STORE, type ModelDeploymentStore } from './model-deployment-store.js';

/** What the deployment config says of the catalog. */
export interface CatalogConfig {
  /** The supported models this install offers; null for all of them. */
  offered: string[] | null;
  /** Old model ids, each pointed at the id that replaces it. */
  aliases: Record<string, string>;
}

export const CATALOG_CONFIG = Symbol('CatalogConfig');

/**
 * The catalog: the supported models this install offers (code, filtered by
 * its config), the model deployments of them the platform and each tenant
 * register under names of their own, and the aliases that point old ids at
 * new ones. Nothing outside the supported list can be named, whoever pays.
 *
 * `owner` is a tenant id, or null for the platform.
 */
@Injectable()
export class ModelDeployments {
  constructor(
    @Inject(MODEL_DEPLOYMENT_STORE) private readonly store: ModelDeploymentStore,
    @Inject(CATALOG_CONFIG) private readonly config: CatalogConfig,
  ) {}

  /**
   * The model an owner means by `id`: its own model deployment of that name,
   * else where this install's aliases point it, then the platform's model
   * deployment of that name, else the supported model. An alias wins over a
   * supported model of the same id, which is how an old one is retired.
   */
  async byId(owner: string | null, id: string): Promise<ModelInfo | null> {
    const resolved = resolveAlias(this.config.aliases, id);
    const ownKey = owner ? keyOf(owner, id) : null;
    // Both candidates in one read; which wins is decided here, in the order above.
    const records = await this.store.byKeys(ownKey ? [ownKey, resolved] : [resolved]);
    const own = ownKey ? records.find((record) => record.key === ownKey) : undefined;
    if (own) return this.deployed(own, 'tenant');
    const platform = records.find((record) => record.key === resolved);
    if (platform && platform.tenantId === null) return this.deployed(platform, 'platform');
    const model = supportedModel(resolved);
    return model && this.isOffered(model.id) ? supportedInfo(model) : null;
  }

  async require(owner: string | null, id: string): Promise<ModelInfo> {
    const found = await this.byId(owner, id);
    if (!found) throw new NotFound('model', id);
    return found;
  }

  /** What an owner can name: the models offered, the platform's model deployments, and its own, which shadow either. */
  async list(owner: string | null): Promise<ModelInfo[]> {
    const byId = new Map<string, ModelInfo>();
    for (const model of SUPPORTED_MODELS) {
      if (this.isOffered(model.id) && !(model.id in this.config.aliases)) byId.set(model.id, supportedInfo(model));
    }
    for (const record of await this.store.visibleTo(owner)) {
      const info = this.deployed(record, record.tenantId ? 'tenant' : 'platform');
      if (info && (info.owner === 'tenant' || !byId.has(info.id) || byId.get(info.id)?.owner === 'platform')) byId.set(info.id, info);
    }
    for (const from of Object.keys(this.config.aliases)) {
      const target = byId.get(resolveAlias(this.config.aliases, from));
      if (target?.owner === 'platform' && !byId.has(from)) target.aliases = [...(target.aliases ?? []), from];
    }
    return [...byId.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
  }

  /** The model deployments an owner registered. */
  async owned(owner: string | null): Promise<ModelInfo[]> {
    return (await this.store.ownedBy(owner)).flatMap((record) => this.deployed(record, owner ? 'tenant' : 'platform', true) ?? []);
  }

  /** Registers a model deployment of a supported model. */
  async put(owner: string | null, id: string, body: PutDeploymentBody): Promise<ModelInfo> {
    const problems = deploymentProblems(id, body);
    if (owner && body?.model && !this.isOffered(body.model)) problems.push(`model: this install does not offer ${body.model}`);
    if (problems.length > 0) throw new InvariantViolation(`The model deployment is invalid: ${problems.join('; ')}.`);
    const model = supportedModel(body.model);
    if (!model) throw new InvariantViolation(`"${body.model}" is not a supported model.`);
    const provider = body.provider ?? model.provider;
    const stored = await this.store.upsert({
      key: owner ? keyOf(owner, id) : id,
      id,
      tenantId: owner,
      model: model.id,
      provider,
      // deploymentProblems has refused a provider with no default.
      externalModelId: body.externalModelId?.trim() ?? defaultExternalModelId(model, provider) ?? model.externalModelId,
      credential: body.credential ?? null,
    });
    return this.deployed(stored, owner ? 'tenant' : 'platform', true) as ModelInfo;
  }

  async remove(owner: string | null, id: string): Promise<void> {
    if (!(await this.store.remove(owner, owner ? keyOf(owner, id) : id))) throw new NotFound('model', id);
  }

  /** A tenant's model deployment of a model this install no longer offers is gone with it; the platform's own stay. */
  private deployed(record: ModelDeploymentRecord, owner: ModelInfo['owner'], always = false): ModelInfo | null {
    if (!always && owner === 'tenant' && !this.isOffered(record.model)) return null;
    return deploymentInfo(record.id, owner, record);
  }

  private isOffered(id: string): boolean {
    return this.config.offered === null || this.config.offered.includes(id);
  }
}

function keyOf(owner: string, id: string): string {
  return `${owner}/${id}`;
}

/** Where `id` ends up through the aliases; cycles are refused when the config loads, and the bound is a backstop. */
export function resolveAlias(aliases: Record<string, string>, id: string): string {
  let at = id;
  for (let hops = 0; hops < 16 && at in aliases; hops += 1) at = aliases[at] as string;
  return at;
}
