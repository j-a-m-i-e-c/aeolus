import { config } from "../config.js";
import logger from "../logger.js";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { SecretsUnavailableError } from "../secrets/errors.js";
import { startSecrets } from "../secrets/startup.js";
import type { Database } from "better-sqlite3";
import type { MachineAccessService } from "../access/service.js";

/** Settle the installation keyring before any consumer reads stored credentials. */
export function openInstallationSecrets(db: Database) {
  const connectorSecretFields = secretFieldLookup(BUNDLED_CONNECTOR_MODULES);
  let secrets: ReturnType<typeof startSecrets>;
  try {
    secrets = startSecrets(db, config.dbPath, connectorSecretFields);
    logger.info(
      { keyring: secrets.paths.keyringFile, installationId: secrets.keyring.installationId, keys: secrets.keyring.keys.map((key) => key.id), outcome: secrets.outcome },
      secrets.outcome === "create-keyring-and-bind"
        ? "Created a new keyring for this installation. Back it up separately from the database: aeolus-secrets backup"
        : "Keyring loaded",
    );
    if (secrets.rotation.action === "completed") {
      logger.warn(
        { fromKeyId: secrets.rotation.fromKeyId, toKeyId: secrets.rotation.toKeyId },
        "Completed an interrupted key rotation after verifying every stored secret under the new key. Back up the keyring: aeolus-secrets backup",
      );
    } else if (secrets.rotation.action === "pending-unused") {
      logger.warn(
        { pendingKeyId: secrets.rotation.pendingKeyId },
        "A key rotation was interrupted before re-encryption; the previous key stays active. Stop the backend and run aeolus-secrets rotate to finish it",
      );
    }
    const { migration } = secrets;
    if (migration.outcome === "migrated") {
      logger.warn(
        { settings: migration.encrypted.settings, connectorFields: migration.encrypted.connectorFields, cleaned: migration.cleaned },
        "Encrypted the stored secrets. Older database backups, snapshots and copies still hold them in plaintext; see docs/reference/operations.md (Secrets at rest)",
      );
      if (migration.plaintextCopies.length > 0) {
        logger.warn({ files: migration.plaintextCopies }, "These older copies beside the database predate encryption and may hold plaintext secrets. They were not deleted");
      }
    }
    if (migration.clearedPlaceholders.length > 0) {
      logger.warn({ locations: migration.clearedPlaceholders }, "A connector stored the placeholder ******** instead of its secret; it was cleared. Enter the secret again in the dashboard");
    }
    if (!migration.cleaned) logger.warn("The post-encryption VACUUM and WAL truncation did not complete; it is retried at the next start");
    if (migration.unknownConnectorTypes > 0) {
      logger.warn({ count: migration.unknownConnectorTypes }, "Connector instances of unregistered types were not examined for secrets");
    }
  } catch (error) {
    if (error instanceof SecretsUnavailableError) logger.fatal({ error: error.message }, "Refusing to start: stored secrets are unavailable");
    throw error;
  }
  return { secrets, connectorSecretFields };
}

export function reportMachineAccess(machineAccessService: Pick<MachineAccessService, "status" | "startupOutcome">) {
  const status = machineAccessService.status();
  if (status.suspended) {
    logger.error(
      { reason: status.reason, credentials: status.invalidates.credentials, grants: status.invalidates.grants, eventApprovals: status.invalidates.eventApprovals },
      "Machine access is suspended: Project API callers get 503 until an admin runs access recovery (Endpoints, or aeolus-secrets access-recovery)",
    );
  } else {
    logger.info("Machine-access journal verified");
  }
  if (machineAccessService.startupOutcome().restoreDetected) {
    logger.error("A restored database was detected: account, password, session and credential withdrawals made after the backup were applied again (H3b)");
  }
}
