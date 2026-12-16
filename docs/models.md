# Models

A definition names a model by id: `model: 'claude-sonnet-5'` on an agent or a
workflow `llm` node. `GET /v1/models` lists what a tenant can name.

## Supported models

Junction calls only the models its code supports: `SUPPORTED_MODELS` in
`apps/api/src/models/domain/supported-models.ts`. For each, the code knows
how to call it, what it can do (tools, images, structured output), its
context window and its price. A new model, or a price change, ships with a
deploy. Whoever pays, whether the platform's key or a tenant's own, the call
is to a supported model.

| id | provider | can be deployed on | in / out per MTok |
| --- | --- | --- | --- |
| `claude-fable-5-1`, `claude-opus-5-5`, `claude-sonnet-5-5` | anthropic | anthropic, bedrock | 10 / 50, 4 / 20, 2 / 10 |
| `claude-haiku-5-5` | anthropic | anthropic, bedrock | 0.10 / 0.50; 0.50 / 2.50 for a prompt over 100K |
| `claude-opus-5`, `claude-sonnet-5`, `claude-haiku-4-5` (legacy) | anthropic | anthropic, bedrock | 5 / 25, 2 / 10, 1 / 5 |
| `gpt-5`, `gpt-5-mini` | openai | openai, azure | 1.25 / 10, 0.25 / 2 |
| `gemini-3-pro` | google | google | 1.25 / 10 |
| `jev` | typesafe | typesafe | 0.04 / 0 |
| `synthetic-fast`, `-slow`, `-toolcaller`, `-flaky` | synthetic | synthetic | free; scripted, for tests and load |

`id` is ours and `externalModelId` is the provider's, so a provider
re-dating a snapshot changes one field and no definitions.

## What this install offers

The deployment config (`docs/deployment.md`) decides which supported
models this install offers, and points old ids at new ones. No `tenants:`
section is needed:

```yaml
version: 1
platform:
  offeredModels: [claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, gpt-5, gpt-5-mini, jev]   # left out: every supported model
  aliases:
    claude-opus-5: claude-opus-5-5
    claude-sonnet-5: claude-sonnet-5-5
    claude-haiku-4-5: claude-haiku-5-5
```

- A model left out of `offeredModels` cannot be named or deployed here.
- An alias points an old id at what replaces it: a definition naming
  `claude-opus-5` runs on `claude-opus-5-5`, with its rate-limit keys, price
  and window. An alias wins over a supported model of the same id, which is
  how one is retired: it is listed under its replacement's `aliases` in
  `GET /v1/models`. Aliases may chain; each must end at a model offered here
  (or a platform model deployment), and a cycle is refused, when the config loads.

## Model deployments

A model deployment is a supported model under a name of its owner's
choosing, run somewhere other than the model's own default: an Azure
deployment of `gpt-5`, a pinned version of `jev`. What it can do and costs
is the supported model's; a model deployment says only where it runs. A
tenant registers its own, after a credential for where it lives:

```http
PUT /v1/credentials/azure-eu
{ "provider": "azure", "apiKey": "…", "azureResource": "shop-eu", "apiVersion": "2024-10-01-preview" }

PUT /v1/models/gpt-5-eu
{ "model": "gpt-5", "provider": "azure", "externalModelId": "prod-gpt5", "credential": "azure-eu" }
```

- `model` must be a supported model this install offers, and `provider`
  one it can be deployed on (`gpt-5` on `openai` or `azure`, say). Anything
  else is a 422.
- `externalModelId` is what the provider calls it (the Azure deployment
  name); it defaults to the model's own name. `provider` defaults to the
  model's own, `credential` to the one named after the provider.
- `owner` on a `GET /v1/models` entry is `tenant` for the tenant's own and
  `platform` for everyone's. A tenant's model deployment is seen by that
  tenant alone, and wins over a platform model or alias of the same id, so
  a tenant can point `gpt-5` at its own Azure deployment without changing a
  definition.
- The platform declares model deployments for every tenant in the
  deployment config, under `platform.deployments`, calling them with
  `platform.credentials`; a tenant the config lists has its own under its
  `deployments` and `credentials`, and its `PUT` and `DELETE` on
  `/v1/models` and `/v1/credentials` answer 403.

A model that is no longer supported takes its deployments with it: they stop
resolving.

Any supported model can also be deployed on the `caller` provider, with no
credential: junction then hands each call to you as a `model_call`
interrupt and you make it with your own key (`docs/caller-models.md`).

### Credentials by name

A credential is named, and is the tenant's the request names in
`Junction-Tenant`. One named after its provider (`PUT
/v1/credentials/anthropic`) is the default for that provider, which is how a
tenant pays for the supported models with its own key. Any other name holds
a second key for a provider, an Azure resource per region say, and a
model deployment names it with `credential`. A call resolves its credential
in this order: the tenant's credential of that name; then, unless the
tenant is `byok_only`, the platform's credential of that name from the
deployment config; then the platform's credential in the environment. A
tenant with no key mode of its own has `platform.keyMode`
(`docs/deployment.md`).

### Amazon Bedrock

Claude on Bedrock is a model deployment of a supported Claude model with
`provider: bedrock`. Its `externalModelId` defaults to Bedrock's id for the
model (`anthropic.claude-sonnet-5-5`); give one to use a regional inference
profile instead. The model's capabilities and prices stay those of the
supported model.

A Bedrock credential carries `aws: { region, … }` and signs in one of four
ways:

| credential | signs in as | for |
| --- | --- | --- |
| `aws: { region, roleArn, externalId? }` | a role junction assumes, with its temporary credentials cached and refreshed | a tenant's own AWS account; the role trusts junction's identity |
| `aws: { region, accessKeyId }`, `apiKey` = secret access key | those keys | an account that cannot grant a role |
| `aws: { region }`, `apiKey` = Bedrock API key | the key, as a bearer token | Bedrock API keys |
| `aws: { region }` alone | junction's own AWS identity (task role, IRSA, Lambda role, the usual AWS env) | the platform only |

A tenant's credential has to name a role or keys; one that names neither
would run on the platform's AWS account, so it is refused. The role ARN,
external id and access key id are not secret and are returned when the
credential is listed; a secret access key or Bedrock API key goes to the
vault like any other key. Junction never falls back to `AWS_*` variables in
its own environment for a tenant's call.

```
PUT /v1/credentials/aws
{ "provider": "bedrock", "aws": { "region": "eu-west-1", "roleArn": "arn:aws:iam::123456789012:role/junction", "externalId": "shop-7" } }

PUT /v1/models/claude-sonnet-5-5
{ "model": "claude-sonnet-5-5", "provider": "bedrock", "credential": "aws" }
```

The second call shadows the supported `claude-sonnet-5-5` for that tenant,
so its existing definitions run on its Bedrock account unchanged. For the
platform, `BEDROCK_REGION` makes Bedrock available on junction's own
identity as the `bedrock` credential, and a `platform.deployments` entry
points a model at it.

## Structured-only models

Some models answer only with structured output: classifiers and decision
models. Their `capabilities.structuredOnly` is true, and junction refuses a
turn that offers them tools or asks for no output schema, before it calls
anything, with `model_unsupported`. Use one as an agent with an
`outputSchema` and no tools, or as a workflow `llm` node with an `output`.

The opposite case is a model that cannot follow a schema at all:
`capabilities.structuredOutput: false`. It is not asked for one, and with
the `structured-output` plugin another model writes the JSON
(`docs/plugins.md`). Fallbacks between models and routing a turn to a
cheaper one are plugins too.

## TypeSafe (Jev)

[Jev](https://docs.typesafe.ai) is TypeSafe's decision model: it takes a
state and typed questions and answers each with probabilities and a
confidence, in tens to hundreds of milliseconds. It is `jev` in the
supported list (the platform's credential `TYPESAFE_API_KEY`, or a tenant
credential named `typesafe`), and a pinned version is a model deployment:
`PUT /v1/models/jev-pinned { "model": "jev", "externalModelId": "jev-1.13.0" }`.

The prompt is the state: a lone message as text, a conversation as
structured data. The questions come from the output schema, one per
property, named by it:

- `z.boolean().describe('Does this convey urgency?')`: a yes/no; true from 0.5.
- `z.number().min(0).max(1).describe(…)`: the probability of yes.
- `z.enum(['billing', 'technical']).describe('Which team?')`: a choice.
- `typesafe.noul`, `typesafe.choice`, `typesafe.score` from the SDK: the
  question as TypeSafe takes it (criteria, levels, structured
  instructions), answered in full, probabilities and confidence included.

```ts
import { z } from 'zod';
import { $, typesafe, workflow } from '@junction/sdk';

const triage = workflow('triage', { input: z.object({ ticket: z.string() }) }, (w) => {
  const decision = w.llm('decide', {
    model: 'jev',
    prompt: w.input.ticket,
    output: z.object({
      team: typesafe.choice('Which team should handle this?', {
        billing: 'Payments, invoicing, refunds',
        technical: 'Bugs, outages, integrations',
      }),
      urgent: typesafe.noul('Does this convey urgency?'),
    }),
  });
  return { team: decision.output.team.choice, confident: $.gt(decision.output.team.confidence, 0.7) };
});
```

All the questions go in one call, which is how TypeSafe prices and speeds
them. A 429 or 529 from TypeSafe is retried with the node's retry policy.

## Not supported, and why

A self-hosted model (vLLM, Ollama) or any model not in the list can't be
called, because junction would know nothing of what it can do or costs.
Adding one is a code change: an entry in `SUPPORTED_MODELS`, deployable on
`openai_compatible`, after which tenants deploy it on their own servers.
