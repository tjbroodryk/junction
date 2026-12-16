# Credentials from your own API

A provider key can live with the caller instead of in junction. A credential
that says `from: <lookup>` has no key of its own: when a model call needs
one, junction asks the lookup's endpoint, keeps the answer in memory for as
long as it says, and never writes it anywhere. Stored keys work as they
always have, and an install can use both: every credential, the platform's
or a tenant's, is either stored or looked up.

## Setting it up

Endpoints are the deployment config's alone, under `platform`:

```yaml
platform:
  credentialLookups:
    app:
      kind: callback
      url: https://app.internal/junction/credentials   # https, or http on localhost or a .svc.cluster.local host
      secret: ${aws-sm:junction/credential-lookup}      # signs each request; a reference, resolved at load
      timeoutMs: 2000                                   # default 2000
      cacheTtlSec: 300                                  # the most an answer is kept for; default 300, 0 keeps none
  credentials:
    anthropic: { from: app }                            # every tenant's key comes from the app
    openai: { apiKey: "${env:OPENAI_KEY}" }             # this one is ours, stored
tenants:
  - id: acme
    credentials:
      anthropic: { apiKey: "${aws-sm:acme/anthropic}" } # acme's own, stored, over the platform's
```

A credential `from` a lookup keeps everything but the key: `baseUrl`,
`headers`, `azureResource`, a Bedrock credential's `aws.region` (and its key
is then a Bedrock API key). Over the API a tenant's credential takes `from`
too, but only a lookup's name, never a URL:

```http
PUT /v1/credentials/anthropic
Junction-Tenant: acme

{ "from": "app" }
```

Which credential a call uses is unchanged: the tenant's own of that name,
else the platform's, else the environment's. Whether either is stored or
looked up only decides where its key comes from.

## The request

```http
POST https://app.internal/junction/credentials
content-type: application/json
x-junction-signature: t=1792100000,v1=<hex HMAC-SHA256 of "<t>.<body>" with the lookup's secret>

{ "tenantId": "acme", "provider": "anthropic", "credential": "anthropic", "runId": "run_…", "rootRunId": "run_…" }
```

`tenantId` is the tenant as requests name it (`Junction-Tenant`). `runId` and
`rootRunId` are left out for a call made outside a run.

## The answers

| Status | Meaning |
|---|---|
| `200 { "apiKey": "…", "ttlSec": 300, "payer": "tenant", "headers": { … } }` | The key. `ttlSec` (default: the lookup's `cacheTtlSec`, and never more) is how long it may be kept; `0` asks every call. `payer` is whose key it is, `tenant` by default or `platform`: billing records it, and a `byok_only` tenant may use a platform credential's key only when it is `tenant`. `headers` go on the call over the credential's own. |
| `404` | This tenant has no key. The step fails with `provider_credential_missing`, naming the credential. Not cached. |
| `5xx`, `429`, `408`, a timeout, a refused connection, a body that is not an answer | The step retries under its retry policy, as for a provider outage (`credential_unavailable`). |
| any other `4xx` | Final (`credential_refused`): usually the endpoint not verifying the signature with the lookup's secret. |

## Keys that change

Calls that miss the cache together make one request. A kept key is the
caller's until its `ttlSec` runs out, so a key rotated or revoked at the
caller can still be in use for that long. When the provider refuses a key
junction kept (`401` or `403`), the key is dropped and the step tries once
more, asking the lookup again (`credential_stale`). When the provider refuses
a key the lookup has just handed out, that is the caller's key being bad,
and the step fails as it would with a bad stored key (`provider_auth`),
rather than asking in a loop.

The key itself is in no error, log or metric. Metrics are
`junction_credential_callback_seconds` (by lookup and outcome: `ok`,
`missing`, `failed`) and `junction_credential_callback_cache_total` (hits and
misses), next to `junction_credential_resolutions_total`.

## Writing the endpoint

The SDK's `credentialLookupHandler` checks the signature (and that `t` is
within five minutes), parses the request, and answers 404 when `resolve`
returns nothing:

```ts
import { credentialLookupHandler } from '@junction/sdk';

const lookup = credentialLookupHandler({
  secret: process.env.JUNCTION_LOOKUP_SECRET!,
  resolve: async ({ tenantId, provider }) => {
    const key = await db.providerKeys.find({ user: tenantId, provider });
    return key ? { apiKey: key.secret, ttlSec: 300 } : null;
  },
});

Bun.serve({ port: 8080, fetch: (request) => lookup(request) });   // or Hono's app.post('/junction/credentials', (c) => lookup(c.req.raw))
```

Without the SDK, `verifyCallbackRequest(secret, headers, rawBody)` does the
check alone, on the body exactly as it arrived.

## Trying it locally

`apps/api/test/app/credential-callback.test.ts` runs it end to end on your
machine: the API booted from a deployment config with a platform credential
`from` a lookup and a tenant with a stored key of its own, a lookup endpoint
built with `credentialLookupHandler`, and a stand-in for Anthropic's API that
answers only to the keys it is told. It checks that each run calls the
provider with the right key, that the kept key is reused, that a rotated key
is asked for again, that a bad, missing or unreachable key fails or retries
as above, and that no looked-up key is anywhere in the database afterwards.

```sh
cd apps/api
TEST_DATABASE_URL=postgres://junction:junction@localhost:5434/junction_test bun test test/app/credential-callback.test.ts
```

It needs only the test database; the endpoint and the provider are local
servers it starts itself.
