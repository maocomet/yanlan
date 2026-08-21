export { ENVELOPE_ALGORITHM, ENVELOPE_VERSION, encryptEnvelope, decryptEnvelope, EnvelopeError } from './envelope.js';
export type { SecretEnvelope } from './envelope.js';
export { redactSecretText } from './redact.js';
export { isSecretRef, parseSecretRef } from './secret-ref.js';
export type { ParsedSecretRef, SecretRef } from './secret-ref.js';
export { InMemorySecretStore, createSecretStore, decodeMasterKey, MASTER_KEY_BYTES } from './SecretStore.js';
export type { SecretStore } from './SecretStore.js';
export {
  ProviderConnectionSecretService,
  keyRefFor,
  parseKeyRef,
  PROVIDER_CONNECTION_PROVIDERS,
  SECRET_VERSION_PREFIX,
} from './provider-connection-secret.js';
export type {
  ProviderConnectionProvider,
  ProviderConnectionCreateInput,
  ProviderConnectionUpdateInput,
} from './provider-connection-secret.js';
export {
  testProviderConnection,
  CONNECTION_TEST_TIMEOUT_MS,
  OPENROUTER_DEFAULT_BASE_URL,
  GLM_DEFAULT_BASE_URL,
  DEEPSEEK_DEFAULT_BASE_URL,
} from './connection-tester.js';
export type { ConnectionTestResult, ConnectionTestStatus, ConnectionTesterDeps } from './connection-tester.js';
