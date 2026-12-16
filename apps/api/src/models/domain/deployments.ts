import type { ModelInfo, PutDeploymentBody } from '@junction/shared/v1';
import { deployableOn, supportedModel, type SupportedModel } from './supported-models.js';

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** Every problem with a model deployment, as `field: message`. */
export function deploymentProblems(id: string, body: PutDeploymentBody): string[] {
  const problems: string[] = [];
  if (!MODEL_ID.test(id)) problems.push('id: letters, digits, ".", "_", ":" and "-", up to 100');
  if (!body || typeof body !== 'object') return [...problems, 'the body is `{ model, provider?, externalModelId?, credential? }`'];
  const model = typeof body.model === 'string' ? supportedModel(body.model) : null;
  if (!model) return [...problems, `model: "${String(body.model)}" is not a supported model; GET /v1/models lists them`];
  const providers = deployableOn(model);
  if (body.provider !== undefined && !providers.includes(body.provider)) problems.push(`provider: ${model.id} runs on ${providers.join(' or ')}`);
  if (body.externalModelId !== undefined && (typeof body.externalModelId !== 'string' || body.externalModelId.trim() === '')) {
    problems.push('externalModelId: what the provider calls it');
  }
  // Another provider calls the model by its own id; with none on record, the model deployment has to say it.
  if (body.provider !== undefined && body.externalModelId === undefined && defaultExternalModelId(model, body.provider) === null) {
    problems.push(`externalModelId: what ${body.provider} calls ${model.id}`);
  }
  if (body.credential !== undefined && (typeof body.credential !== 'string' || body.credential.trim() === '')) problems.push('credential: a credential name');
  return problems;
}

/**
 * What a provider calls a model when the model deployment does not say: its
 * own id on its own provider, the id on record for another, else null. Azure
 * deployment names are the operator's, so an Azure deployment of a GPT model
 * falls back to the model's own id, as before.
 */
export function defaultExternalModelId(model: SupportedModel, provider: string): string | null {
  if (provider === model.provider) return model.externalModelId;
  const known = model.externalIds?.[provider as keyof NonNullable<SupportedModel['externalIds']>];
  if (known) return known;
  return provider === 'bedrock' ? null : model.externalModelId;
}

/** A supported model as a definition names it directly. */
export function supportedInfo(model: SupportedModel): ModelInfo {
  return {
    id: model.id,
    owner: 'platform',
    provider: model.provider,
    externalModelId: model.externalModelId,
    displayName: model.displayName,
    capabilities: model.capabilities,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    inputCostPerMTok: model.inputCostPerMTok,
    outputCostPerMTok: model.outputCostPerMTok,
    ...(model.longPrompt ? { longPrompt: model.longPrompt } : {}),
    credential: null,
    synthetic: model.synthetic ?? false,
    deprecated: false,
  };
}

/** A model deployment: the supported model it is, called what the model deployment says. Null when that model is no longer supported. */
/** A model deployment as stored, under `key`: its id for the platform's, `<tenant>/<id>` for a tenant's. */
export interface ModelDeploymentRecord {
  key: string;
  id: string;
  /** Null for the platform's. */
  tenantId: string | null;
  model: string;
  provider: string;
  externalModelId: string;
  credential: string | null;
}

export function deploymentInfo(
  id: string,
  owner: ModelInfo['owner'],
  deployment: { model: string; provider: string; externalModelId: string; credential: string | null },
): ModelInfo | null {
  const model = supportedModel(deployment.model);
  if (!model) return null;
  return {
    ...supportedInfo(model),
    id,
    owner,
    deploymentOf: model.id,
    provider: deployment.provider as ModelInfo['provider'],
    externalModelId: deployment.externalModelId,
    credential: deployment.credential,
  };
}
