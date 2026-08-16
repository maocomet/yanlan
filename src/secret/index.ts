export { ENVELOPE_ALGORITHM, ENVELOPE_VERSION, encryptEnvelope, decryptEnvelope, EnvelopeError } from './envelope.js';
export type { SecretEnvelope } from './envelope.js';
export { redactSecretText } from './redact.js';
export { isSecretRef, parseSecretRef } from './secret-ref.js';
export type { ParsedSecretRef, SecretRef } from './secret-ref.js';
export { InMemorySecretStore, createSecretStore, decodeMasterKey, MASTER_KEY_BYTES } from './SecretStore.js';
export type { SecretStore } from './SecretStore.js';
