import { Inject, Injectable } from '@nestjs/common';
import { AiSdkModelCaller } from '../infrastructure/ai-sdk/ai-sdk-model-caller.js';
import { CallerModelCaller } from './caller-model-caller.js';
import type { CatalogModel } from './model-catalog.js';
import type { CallCredential, ModelCaller, ModelRequest, ModelStream } from './ports.js';

/** Sends a call where its model's deployment says it is made: by the caller, or by junction through a provider. */
@Injectable()
export class RoutedModelCaller implements ModelCaller {
  constructor(
    @Inject(AiSdkModelCaller) private readonly providers: ModelCaller,
    private readonly callers: CallerModelCaller,
  ) {}

  stream(request: ModelRequest): Promise<ModelStream> {
    return this.for(request.model).stream(request);
  }

  credential(tenantId: string, model: CatalogModel, run?: { runId: string; rootRunId: string }): Promise<CallCredential> {
    return this.for(model).credential(tenantId, model, run);
  }

  private for(model: CatalogModel): ModelCaller {
    return model.provider === 'caller' ? this.callers : this.providers;
  }
}
