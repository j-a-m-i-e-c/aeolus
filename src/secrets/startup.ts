// src/secrets/startup.ts — everything the backend does with secrets before serving (H2b, H2c):
// bind the keyring (bootstrap.ts), finish a key rotation whose re-encryption committed
// (key-rotation.ts, verified before the key is promoted), encrypt any plaintext secrets
// (migration.ts), then install the codec that every later read and write goes through
// (secret-store.ts). Any failure throws SecretsUnavailableError and the backend does not start.

import type { Database as DatabaseType } from "better-sqlite3";
import { bootstrapSecrets, type BootstrapResult } from "./bootstrap.js";
import { resumeRotationAtStartup, type RotationPoint, type StartupRotation } from "./key-rotation.js";
import { migrateSecrets, type MigrationReport } from "./migration.js";
import { createSecretCodec, installSecretCodec, type SecretFieldLookup } from "./secret-store.js";

export interface SecretsStartup extends BootstrapResult {
  migration: MigrationReport;
  rotation: StartupRotation;
}

export function startSecrets(
  db: DatabaseType,
  dbPath: string,
  lookup: SecretFieldLookup,
  env: NodeJS.ProcessEnv = process.env,
  options: { rotationFault?: (point: RotationPoint) => void } = {},
): SecretsStartup {
  installSecretCodec(null);
  const bootstrap = bootstrapSecrets(db, dbPath, lookup, { env });
  const { keyring, rotation } = resumeRotationAtStartup(db, bootstrap.paths.keyringFile, bootstrap.keyring, lookup, { fault: options.rotationFault });
  const migration = migrateSecrets(db, keyring, {
    lookup,
    checkpointDir: bootstrap.paths.dir,
    dbPath,
  });
  installSecretCodec(createSecretCodec(keyring));
  return { ...bootstrap, keyring, migration, rotation };
}
