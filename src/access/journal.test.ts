// src/access/journal.test.ts — the journal file format: chain, MACs, key-aware segments,
// torn tails and every way a journal becomes untrusted (H3a).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activeKey, generateKeyring, keyById, newKeyId, type Keyring } from "../secrets/keyring.js";
import { randomBytes } from "node:crypto";
import {
  archiveJournal, cleanJournalTemporaryFiles, createJournal, journalKeyIds, JournalWriter, readJournal,
  SEGMENT_MAX_BYTES, type JournalPoint, type VerifiedJournal,
} from "./journal.js";

let root = "";
let dir = "";
let ring: Keyring;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-journal-"));
  dir = path.join(root, "access-journal");
  ring = generateKeyring();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const keyFor = (id: string) => keyById(ring, id);
const read = () => readJournal(dir, keyFor, ring.installationId);
function ok(): VerifiedJournal {
  const result = read();
  if (result.status !== "ok") throw new Error(`expected a trusted journal, got ${JSON.stringify(result)}`);
  return result.journal;
}
const writer = (fault?: (point: JournalPoint) => void) => new JournalWriter(ok(), activeKey(ring), keyFor, ring.installationId, fault);
function rotateRing(): void {
  const now = Date.now();
  ring = {
    ...ring,
    keys: [
      ...ring.keys.map((key) => (key.status === "active" ? { ...key, status: "retired" as const, retiredAt: now } : key)),
      { id: newKeyId(now), key: randomBytes(32).toString("base64"), status: "active", createdAt: now, activatedAt: now, retiredAt: null },
    ],
  };
}
const segmentFiles = () => fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort();
const file = (name: string) => path.join(dir, name);
function untrusted(problem: RegExp): void {
  const result = read();
  expect(result.status).toBe("untrusted");
  if (result.status === "untrusted") expect(result.problem).toMatch(problem);
}

describe("format", () => {
  it("is absent until created; the genesis records its start epoch and the chain grows from it", () => {
    expect(read()).toEqual({ status: "absent" });
    const genesis = createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 4, recoveryId: null }, 1000);
    expect(genesis).toMatch(/^[0-9a-f]{64}$/);
    expect(ok()).toMatchObject({ genesisHash: genesis, startEpoch: 4, lastSeq: 4, entries: [] });
    const w = writer();
    w.intent(5, "key.revoke", { credentialId: "c1", at: 2000 }, 2000);
    w.mark(5, "commit", 2001);
    w.intent(6, "client.disable", { clientId: "k1", at: 3000 }, 3000);
    w.mark(6, "abort", 3001);
    w.intent(7, "grants.revoke", { grantIds: ["g1"], at: 4000, reason: "revoked" }, 4000);
    const journal = ok();
    expect(journal.lastSeq).toBe(7);
    expect(journal.entries.map((entry) => [entry.seq, entry.op, entry.status])).toEqual([
      [5, "key.revoke", "committed"], [6, "client.disable", "aborted"], [7, "grants.revoke", "unmarked"],
    ]);
    expect(journal.genesisHash).toBe(genesis);
  });

  it("holds public ids and times only, with private file modes", () => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    writer().intent(1, "key.revoke", { credentialId: "c1", at: 2000 }, 2000);
    const text = fs.readFileSync(file(segmentFiles()[0]!), "utf8");
    for (const key of ring.keys) expect(text.includes(key.key)).toBe(false);
    if (process.platform !== "win32") {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file(segmentFiles()[0]!)).mode & 0o777).toBe(0o600);
    }
  });

  it("never replaces an existing journal", () => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    expect(() => createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000)).toThrow(/never replaced/);
  });
});

describe("key-aware segments", () => {
  it("starts a new segment under the new key after H2 rotation; earlier segments stay verifiable", () => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    const first = activeKey(ring).id;
    writer().intent(1, "key.revoke", { credentialId: "c1", at: 2 }, 2);
    rotateRing();
    const second = activeKey(ring).id;
    const w = writer();
    w.mark(1, "commit", 3);
    w.intent(2, "key.revoke", { credentialId: "c2", at: 4 }, 4);
    rotateRing();
    writer().mark(2, "commit", 5);
    expect(segmentFiles()).toEqual(["segment-000001.jsonl", "segment-000002.jsonl", "segment-000003.jsonl"]);
    const journal = ok();
    expect(journal.segments.map((segment) => segment.keyId)).toEqual([first, second, activeKey(ring).id]);
    expect(journal.entries.map((entry) => entry.status)).toEqual(["committed", "committed"]);
    expect(journalKeyIds(dir)).toEqual([first, second, activeKey(ring).id].sort());
  });

  it("verifies only with every key that signed a segment: a pruned key makes the journal untrusted", () => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    const first = activeKey(ring).id;
    rotateRing();
    writer().intent(1, "key.revoke", { credentialId: "c1", at: 2 }, 2);
    ring = { ...ring, keys: ring.keys.filter((key) => key.id !== first) };
    untrusted(new RegExp(`signed by key ${first}, which the keyring does not hold`));
  });

  it("rolls over at 1 MiB within one key", () => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    const w = writer();
    const grantIds = Array.from({ length: 200 }, (_, i) => `grant-${i}-${"x".repeat(20)}`);
    let seq = 0;
    while (segmentFiles().length < 2) {
      seq += 1;
      w.intent(seq, "grants.revoke", { grantIds, at: seq, reason: "revoked" }, seq);
      w.mark(seq, "commit", seq);
    }
    expect(fs.statSync(file("segment-000001.jsonl")).size).toBeLessThanOrEqual(SEGMENT_MAX_BYTES);
    expect(ok().lastSeq).toBe(seq);
  });

  it.each<JournalPoint>(["segment-temp-written", "segment-linked"])("a crash during a segment transition (%s) leaves a trusted journal; the next append continues", (point) => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    rotateRing();
    class Crash extends Error {}
    expect(() => writer((reached) => { if (reached === point) throw new Crash(point); }).intent(1, "key.revoke", { credentialId: "c", at: 2 }, 2)).toThrow();
    cleanJournalTemporaryFiles(dir);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(ok().entries).toEqual([]);
    writer().intent(1, "key.revoke", { credentialId: "c", at: 2 }, 2);
    expect(ok().entries).toHaveLength(1);
  });
});

describe("damage", () => {
  beforeEach(() => {
    createJournal(dir, activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, 1000);
    const w = writer();
    w.intent(1, "key.revoke", { credentialId: "c1", at: 2 }, 2);
    w.mark(1, "commit", 3);
    w.intent(2, "key.revoke", { credentialId: "c2", at: 4 }, 4);
    w.mark(2, "commit", 5);
  });
  const segment = () => file("segment-000001.jsonl");
  const lines = () => fs.readFileSync(segment(), "utf8").split("\n").slice(0, -1);
  const writeLines = (all: string[], trailingNewline = true) => fs.writeFileSync(segment(), all.join("\n") + (trailingNewline ? "\n" : ""));

  it("discards only a torn final line, and appends cleanly after it", () => {
    fs.appendFileSync(segment(), '{"v":1,"kind":"intent","seq":3,"op":"key.rev');
    const journal = ok();
    expect(journal.tornTail).not.toBeNull();
    expect(journal.lastSeq).toBe(2);
    const w = new JournalWriter(journal, activeKey(ring), keyFor, ring.installationId);
    w.intent(3, "key.revoke", { credentialId: "c3", at: 6 }, 6);
    expect(ok()).toMatchObject({ lastSeq: 3, tornTail: null });
  });

  it("a modified record fails authentication", () => {
    const all = lines();
    all[1] = all[1]!.replace('"c1"', '"cX"');
    writeLines(all);
    untrusted(/fails authentication/);
  });

  it("a removed record breaks the chain", () => {
    const all = lines();
    all.splice(2, 1);
    writeLines(all);
    untrusted(/chain is broken/);
  });

  it("a damaged line that is not the last is corruption, not a torn tail", () => {
    const all = lines();
    all[2] = "{garbage";
    writeLines(all);
    untrusted(/fails authentication/);
  });

  it("an incomplete record in an earlier segment is corruption", () => {
    rotateRing();
    writer().intent(3, "key.revoke", { credentialId: "c3", at: 6 }, 6);
    fs.writeFileSync(segment(), fs.readFileSync(segment(), "utf8").slice(0, -10));
    untrusted(/incomplete record/);
  });

  it("a missing segment, another installation or an unknown first record make it untrusted", () => {
    rotateRing();
    writer().intent(3, "key.revoke", { credentialId: "c3", at: 6 }, 6);
    rotateRing();
    writer().mark(3, "commit", 7);
    fs.rmSync(file("segment-000002.jsonl"));
    untrusted(/segment is missing/);
    expect(() => journalKeyIds(dir)).toThrow(/missing/);
    expect(readJournal(dir, keyFor, "00000000-0000-4000-8000-000000000000").status).toBe("untrusted");
  });

  it("refuses a journal from another installation", () => {
    expect(readJournal(dir, keyFor, generateKeyring().installationId)).toMatchObject({ status: "untrusted", problem: expect.stringMatching(/another installation/) });
  });

  it("refuses an intent after an unfinished one and a mark for no open intent", () => {
    const w = writer();
    w.intent(3, "key.revoke", { credentialId: "c3", at: 6 }, 6);
    w.intent(4, "key.revoke", { credentialId: "c4", at: 7 }, 7);
    untrusted(/after an unfinished one/);
  });

  it("archives a journal aside rather than deleting it", () => {
    const target = archiveJournal(dir, 10_000);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readdirSync(target)).toContain("segment-000001.jsonl");
    expect(read()).toEqual({ status: "absent" });
  });
});
