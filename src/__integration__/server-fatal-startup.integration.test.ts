import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import logger from "../logger.js";
import { SecretsUnavailableError } from "../secrets/bootstrap.js";

it("refuses to serve when a keyring would be included in database backups", async () => {
  const { dbPath, signals, exit, listen, connect } = isolateServer();
  vi.stubEnv("AEOLUS_SECRETS_DIR", join(dirname(dbPath), "secrets"));
  const fatal = vi.spyOn(logger, "fatal");
  const error = vi.spyOn(logger, "error");

  await import("../index.js");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1));
  expect(fatal).toHaveBeenCalledWith(
    { error: expect.stringContaining("must not be inside the database directory") },
    expect.stringContaining("Refusing to start"),
  );
  expect(error).toHaveBeenCalledWith(expect.any(SecretsUnavailableError), "Fatal error during startup");
  expect(connect).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
  expect(signals.listenerCount("SIGTERM")).toBe(0);
  expect(signals.listenerCount("SIGINT")).toBe(0);
}, 15000);
