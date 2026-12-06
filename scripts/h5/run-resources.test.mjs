// scripts/h5/run-resources.test.mjs — the drill removes only what its own run created.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createRunResources, labelFor, ResourceCollisionError } from "./run-resources.mjs";

/** A fake docker CLI over in-memory containers, volumes and networks. */
function fakeDocker(existing = {}) {
  const state = { container: new Set(existing.container ?? []), volume: new Set(existing.volume ?? []), network: new Set(existing.network ?? []) };
  const calls = [];
  const failOn = new Set();
  const docker = (argv) => {
    calls.push(argv.join(" "));
    if ([...failOn].some((pattern) => argv.join(" ").includes(pattern))) throw new Error(`injected failure: ${argv.join(" ")}`);
    const last = argv.at(-1);
    const [a, b] = argv;
    const kind = a === "volume" ? "volume" : a === "network" ? "network" : "container";
    if (a === "inspect" || b === "inspect") { if (!state[kind].has(last)) throw new Error("No such object"); return "[]"; }
    if (b === "create") { state[kind].add(last); return last; }
    if (a === "run") { state.container.add(argv[argv.indexOf("--name") + 1]); return "id"; }
    if (a === "rm" || b === "rm") { if (!state[kind].delete(last)) throw new Error("No such object"); return last; }
    throw new Error(`unexpected docker ${argv.join(" ")}`);
  };
  return { docker, state, calls, failOn };
}
const removals = (calls) => calls.filter((call) => /^(rm |volume rm |network rm )/.test(call));

describe("drill run resources", () => {
  it("names every resource for its own run, and two runs never share a name", () => {
    const { docker } = fakeDocker();
    const a = createRunResources({ docker });
    const b = createRunResources({ docker });
    assert.notEqual(a.runId, b.runId);
    assert.match(a.name("data"), new RegExp(`^aeolus-h5-${a.runId}-data$`));
    assert.notEqual(a.name("data"), b.name("data"));
  });

  it("refuses a name collision without removing or changing the existing resource", () => {
    const { docker, state, calls } = fakeDocker({ volume: ["aeolus-h5-abcd1234-data"], container: ["aeolus-h5-abcd1234-backend"], network: ["aeolus-h5-abcd1234-net"] });
    const run = createRunResources({ docker, runId: "abcd1234" });
    assert.throws(() => run.createVolume(run.name("data")), ResourceCollisionError);
    assert.throws(() => run.createNetwork(run.name("net")), ResourceCollisionError);
    assert.throws(() => run.runContainer(run.name("backend"), ["image"]), ResourceCollisionError);
    assert.deepEqual(run.cleanup(), { removed: [], kept: [], failed: [] });
    assert.deepEqual(removals(calls), []);
    assert.ok(state.volume.has("aeolus-h5-abcd1234-data") && state.container.has("aeolus-h5-abcd1234-backend") && state.network.has("aeolus-h5-abcd1234-net"));
  });

  it("leaves an earlier run's resources and the old fixed names alone, whether this run ends normally or setup fails", () => {
    const earlier = ["aeolus-h5-data", "aeolus-h5-secrets", "aeolus-h5-0ld0ld00-data"];
    const { docker, state, calls, failOn } = fakeDocker({ volume: earlier, container: ["aeolus-h5-backend", "aeolus-h5-0ld0ld00-backend"], network: ["aeolus-h5-net"] });
    const run = createRunResources({ docker, runId: "new00001" });
    run.createNetwork(run.name("net"));
    run.createVolume(run.name("data"));
    failOn.add("volume create --label aeolus.h5.run=new00001 aeolus-h5-new00001-secrets");
    assert.throws(() => run.createVolume(run.name("secrets")), /injected failure/);
    const result = run.cleanup();
    assert.deepEqual(result.removed.sort(), ["aeolus-h5-new00001-data", "aeolus-h5-new00001-net"]);
    for (const call of removals(calls)) assert.match(call, /aeolus-h5-new00001-/);
    for (const volume of earlier) assert.ok(state.volume.has(volume), volume);
    assert.ok(state.container.has("aeolus-h5-backend") && state.container.has("aeolus-h5-0ld0ld00-backend") && state.network.has("aeolus-h5-net"));
  });

  it("owns a container that docker run created before failing, and nothing it did not create", () => {
    const { docker, state, failOn } = fakeDocker();
    const run = createRunResources({ docker, runId: "port0001" });
    // docker run fails after creating the container, as with a port already in use.
    const realDocker = docker;
    const failingRun = (argv) => { if (argv[0] === "run") { realDocker(argv); throw new Error("port is already allocated"); } return realDocker(argv); };
    const partial = createRunResources({ docker: failingRun, runId: "port0002" });
    assert.throws(() => partial.runContainer(partial.name("backend"), ["image"]), /port is already allocated/);
    assert.deepEqual(partial.owned(), [{ kind: "container", name: "aeolus-h5-port0002-backend" }]);
    failOn.add("run -d --name aeolus-h5-port0001-backend");
    assert.throws(() => run.runContainer(run.name("backend"), ["image"]), /injected failure/);
    assert.deepEqual(run.owned(), []);
    assert.deepEqual(partial.cleanup().removed, ["aeolus-h5-port0002-backend"]);
    assert.equal(state.container.size, 0);
  });

  it("removes only its own containers on request, and cleans up in dependency order, once", () => {
    const { docker, state, calls } = fakeDocker({ container: ["aeolus-h5-other-run-backend"] });
    const run = createRunResources({ docker, runId: "order001" });
    run.createNetwork(run.name("net"));
    run.createVolume(run.name("data"));
    run.runContainer(run.name("broker"), ["image"]);
    run.runContainer(run.name("backend"), ["image"]);
    run.removeContainer(run.name("backend"));
    assert.throws(() => run.removeContainer("aeolus-h5-other-run-backend"), /not created by run/);
    assert.throws(() => run.removeContainer(run.name("backend")), /not created by run/);
    const result = run.cleanup();
    assert.deepEqual(result.removed, ["aeolus-h5-order001-broker", "aeolus-h5-order001-data", "aeolus-h5-order001-net"]);
    assert.deepEqual(run.cleanup().removed, []);
    assert.ok(state.container.has("aeolus-h5-other-run-backend"));
    assert.equal(removals(calls).filter((call) => call.includes("order001-backend")).length, 1);
  });

  it("with keep, removes nothing and reports what it kept", () => {
    const { docker, state, calls } = fakeDocker();
    const run = createRunResources({ docker, runId: "keep0001" });
    run.createNetwork(run.name("net"));
    run.createVolume(run.name("data"));
    run.runContainer(run.name("backend"), ["image"]);
    const result = run.cleanup({ keep: true });
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.kept.sort(), ["aeolus-h5-keep0001-backend", "aeolus-h5-keep0001-data", "aeolus-h5-keep0001-net"]);
    assert.deepEqual(removals(calls), []);
    assert.equal(state.container.size + state.volume.size + state.network.size, 3);
  });

  it("keeps a resource it failed to remove, so a later cleanup can retry it", () => {
    const { docker, failOn } = fakeDocker();
    const run = createRunResources({ docker, runId: "retry001" });
    run.createVolume(run.name("data"));
    failOn.add("volume rm aeolus-h5-retry001-data");
    assert.deepEqual(run.cleanup().failed, ["aeolus-h5-retry001-data"]);
    failOn.clear();
    assert.deepEqual(run.cleanup().removed, ["aeolus-h5-retry001-data"]);
  });

  it("labels resources for their prefix", () => {
    assert.equal(labelFor("aeolus-h5-"), "aeolus.h5.run");
    assert.equal(labelFor("aeolus-h6-"), "aeolus.h6.run");
    const { docker, calls } = fakeDocker();
    const run = createRunResources({ docker, runId: "lab00001", prefix: "aeolus-h6-" });
    run.createVolume(run.name("data"));
    assert.equal(run.label, "aeolus.h6.run=lab00001");
    assert.ok(calls.includes("volume create --label aeolus.h6.run=lab00001 aeolus-h6-lab00001-data"));
  });

  it("refuses to create a resource that is not named for this run", () => {
    const { docker } = fakeDocker();
    const run = createRunResources({ docker, runId: "name0001" });
    assert.throws(() => run.createVolume("aeolus-h5-data"), /not named for run/);
    assert.throws(() => createRunResources({ docker, runId: "../x" }), /invalid run id/);
  });
});

describe("the drill script", () => {
  const source = fs.readFileSync(new URL("./adverse-drill.mjs", import.meta.url), "utf8");

  it("removes Docker resources only through its run's resource set", () => {
    assert.doesNotMatch(source, /\[\s*"rm"/);
    assert.doesNotMatch(source, /"(volume|network)",\s*"rm"/);
    assert.match(source, /run\.cleanup\(\{ keep \}\)/);
  });

  it("publishes no fixed host port and never deletes an earlier run's results", () => {
    assert.doesNotMatch(source, /127\.0\.0\.1:\d+:3001/);
    assert.doesNotMatch(source, /rmSync\(/);
    assert.match(source, /"h5-drill", run\.runId/);
  });
});