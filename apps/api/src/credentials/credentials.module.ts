import { Global, Module } from '@nestjs/common';
import { CredentialResolver } from './application/credential-resolver.js';
import { CredentialService } from './application/credential.service.js';
import { CREDENTIAL_STORE } from './application/credential-store.js';
import { PostgresCredentialStore } from './infrastructure/postgres/postgres-credential-store.js';

/** Credentials, for every context: the API and the reconciler write them, the harness resolves one per model call. */
@Global()
@Module({
  providers: [{ provide: CREDENTIAL_STORE, useClass: PostgresCredentialStore }, CredentialService, CredentialResolver],
  exports: [CREDENTIAL_STORE, CredentialService, CredentialResolver],
})
export class CredentialsModule {}
