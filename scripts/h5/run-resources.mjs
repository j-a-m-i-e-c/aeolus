// scripts/h5/run-resources.mjs — Docker resources owned by one drill run.
//
// Every run gets its own id, and every container, volume and network it creates is
// named <prefix><run id>-… (aeolus-h5-… by default) and labelled with the run id
// (aeolus.h5.run=<run id>; aeolus.h6.run for the prefix aeolus-h6-). A resource is
// created only if no resource of that name exists (a collision is refused, never
// cleared), and cleanup removes only what this run created and has not already
// removed. With keep, nothing is removed. Nothing here depends on a running Docker:
// the docker function is injected, so tests can drive it with a fake.
import { randomBytes } from "node:crypto";

export const LABEL = "aeolus.h5.run";
/** The label key for a prefix: aeolus-h5- gives aeolus.h5.run. */
export const labelFor = (prefix) => `${prefix.replace(/-$/, "").replace(/-/g, ".")}.run`;
const INSPECT = { container: ["inspect", "--type", "container"], volume: ["volume", "inspect"], network: ["network", "inspect"] };
const REMOVE = { container: ["rm", "-f"], volume: ["volume", "rm"], network: ["network", "rm"] };
/** Containers go first: a volume or network in use cannot be removed. */
const REMOVAL_ORDER = ["container", "volume", "network"];

export class ResourceCollisionError extends Error {}

export function newRunId() {
  return randomBytes(4).toString("hex");
}

/**
 * @param {{ docker: (argv: string[]) => string, runId?: string, prefix?: string }} options
 * `docker` runs one docker command and throws when it fails.
 */
export function createRunResources({ docker, runId = newRunId(), prefix = "aeolus-h5-" }) {
  if (!/^[a-z0-9]{4,16}$/.test(runId)) throw new Error(`invalid run id ${runId}`);
  const base = `${prefix}${runId}-`;
  const labelKey = labelFor(prefix);
  /** @type {Map<string, "container" | "volume" | "network">} */
  const owned = new Map();
  const name = (suffix) => `${base}${suffix}`;

  function exists(kind, resource) {
    try {
      docker([...INSPECT[kind], resource]);
      return true;
    } catch {
      return false;
    }
  }

  /** Refuse, without changing anything, if a resource of this name already exists. */
  function claim(kind, resource) {
    if (!resource.startsWith(base)) throw new Error(`${resource} is not named for run ${runId}`);
    if (owned.has(resource)) throw new ResourceCollisionError(`${resource} is already in use by this run`);
    if (exists(kind, resource)) {
      throw new ResourceCollisionError(`A ${kind} named ${resource} already exists. The drill never removes resources it did not create; remove it yourself if it is a leftover.`);
    }
  }

  return {
    runId,
    label: `${labelKey}=${runId}`,
    name,
    owned: () => [...owned.entries()].map(([resource, kind]) => ({ kind, name: resource })),
    createNetwork(resource) {
      claim("network", resource);
      docker(["network", "create", "--label", `${labelKey}=${runId}`, resource]);
      owned.set(resource, "network");
      return resource;
    },
    createVolume(resource) {
      claim("volume", resource);
      docker(["volume", "create", "--label", `${labelKey}=${runId}`, resource]);
      owned.set(resource, "volume");
      return resource;
    },
    /** `docker run -d --name <resource> --label … <argv…>`. Owned even if the run fails part-way. */
    runContainer(resource, argv) {
      claim("container", resource);
      owned.set(resource, "container");
      try {
        return docker(["run", "-d", "--name", resource, "--label", `${labelKey}=${runId}`, ...argv]);
      } catch (error) {
        // docker run may have created the container before failing (a port in use).
        if (!exists("container", resource)) owned.delete(resource);
        throw error;
      }
    },
    /** Remove one container this run created. Anything else is refused. */
    removeContainer(resource) {
      if (owned.get(resource) !== "container") throw new Error(`refusing to remove ${resource}: not created by run ${runId}`);
      docker([...REMOVE.container, resource]);
      owned.delete(resource);
    },
    /**
     * Remove everything this run still owns, or with keep nothing. Returns what was
     * removed, what was kept, and any removal that failed (it stays owned).
     */
    cleanup({ keep = false } = {}) {
      const all = [...owned.entries()];
      if (keep) return { removed: [], kept: all.map(([resource]) => resource), failed: [] };
      const removed = [];
      const failed = [];
      for (const kind of REMOVAL_ORDER) {
        for (const [resource, resourceKind] of all) {
          if (resourceKind !== kind) continue;
          try {
            docker([...REMOVE[kind], resource]);
            owned.delete(resource);
            removed.push(resource);
          } catch {
            failed.push(resource);
          }
        }
      }
      return { removed, kept: [], failed };
    },
  };
}
