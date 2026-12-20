// src/access/journal.ts — the machine-access journal on the secrets volume (H3a).
//
// An append-only, MACed, hash-chained record of every change that reduces machine
// access (Project API keys, clients, grants, publications), written and fsynced before
// the database change commits. A database restored to an older state is then detected
// at startup, and the withdrawals it lost are applied again.
//
// Layout: AEOLUS_SECRETS_DIR/access-journal/segment-NNNNNN.jsonl, numbered from 1.
// Every line is one JSON record, in a fixed key order, with `mac` last:
//
//   base    first line of every segment: segment number, the H2 key id whose derived
//           key MACs this segment, the H2 installation id; in segment 1 also
//           genesis, startEpoch and recoveryId
//   intent  seq, op, targets, at        (before the database transaction)
//   commit  seq, at                     (after it committed)
//   abort   seq, at                     (after it failed)
//
// `prev` is the SHA-256 of the previous line, across segments, so the whole journal is
// one chain. `mac` is HMAC-SHA256 of the line without `mac`, under
// accessJournalMacKey(segment key). A new segment starts at 1 MiB, or when H2 has
// rotated the active key; it is created complete (temporary file, fsync, link, directory
// fsync), so a segment either exists with its base record or not at all.
//
// Only the last line of the last segment may be torn (a crash during an append, which
// writes the line and its newline in one call): it is discarded. Any other damage, a
// missing segment, a MAC or chain failure, or an unknown key makes the journal
// untrusted. Records hold public ids and times only, never a secret.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { accessJournalMacKey, type RootKey } from "../secrets/envelope.js";
import { fsyncDirectory, keyById, type Keyring } from "../secrets/keyring.js";

export const JOURNAL_DIR_NAME = "access-journal";
export const SEGMENT_MAX_BYTES = 1024 * 1024;
const SEGMENT_FILE = /^segment-(\d{6})\.jsonl$/;
const TEMP_FILE = /^\.segment-\d{6}\.[0-9a-f]+\.tmp$/;
const ZERO_HASH = "0".repeat(64);
const MAC_LABEL = "aeolus-access-journal|";

export const JOURNAL_OPS = [
  "key.revoke", "key.expire", "client.disable", "grants.revoke",
  "api.unpublish", "api.delete", "publisher.withdrawn", "access.recovery",
  "api.slug.retire", "automation.disable",
  "user.delete", "user.demote", "user.password", "sessions.revoke", "mqtt.credential.delete",
  "event.subscriptions.reduce",
] as const;
export type JournalOp = (typeof JOURNAL_OPS)[number];

export interface JournalIntent {
  seq: number;
  op: JournalOp;
  targets: Record<string, unknown>;
  at: number;
}

export interface JournalEntry extends JournalIntent {
  status: "committed" | "aborted" | "unmarked";
}

export interface JournalSegment {
  number: number;
  keyId: string;
  file: string;
  bytes: number;
}

export interface VerifiedJournal {
  dir: string;
  genesisHash: string;
  startEpoch: number;
  recoveryId: string | null;
  /** When the genesis was written (for a recovery genesis, when everything was revoked). */
  genesisAt: number;
  entries: JournalEntry[];
  /** The highest intent seq, or startEpoch when there is none (J). */
  lastSeq: number;
  lastHash: string;
  segments: JournalSegment[];
  /** A torn final line to discard before appending. */
  tornTail: { file: string; keepBytes: number } | null;
}

export type JournalRead =
  | { status: "absent" }
  | { status: "untrusted"; problem: string }
  | { status: "ok"; journal: VerifiedJournal };

/** Crash points inside segment creation, for tests. */
export type JournalPoint = "segment-temp-written" | "segment-linked";

export class JournalWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalWriteError";
  }
}

export const journalDir = (secretsDir: string): string => path.join(secretsDir, JOURNAL_DIR_NAME);
const segmentName = (n: number): string => `segment-${String(n).padStart(6, "0")}.jsonl`;
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function mac(key: Buffer, body: string): string {
  return createHmac("sha256", key).update(MAC_LABEL + body, "utf8").digest("hex");
}

/** Serialise a record (fixed key order as built) with its MAC appended last. */
function seal(record: Record<string, unknown>, key: Buffer): string {
  const body = JSON.stringify(record);
  return JSON.stringify({ ...record, mac: mac(key, body) });
}

function macMatches(line: string, key: Buffer): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { mac: given, ...rest } = parsed as Record<string, unknown>;
  if (typeof given !== "string" || !/^[0-9a-f]{64}$/.test(given)) return null;
  const expected = Buffer.from(mac(key, JSON.stringify(rest)), "hex");
  if (!timingSafeEqual(expected, Buffer.from(given, "hex"))) return null;
  return rest;
}

const isInt = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

function listSegmentFiles(dir: string): Array<{ number: number; file: string }> {
  return fs.readdirSync(dir).map((name) => SEGMENT_FILE.exec(name)).filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ number: Number(m[1]), file: path.join(dir, m[0]) })).sort((a, b) => a.number - b.number);
}

function listSegments(dir: string): Array<{ number: number; file: string }> | "gap" {
  const found = listSegmentFiles(dir);
  return found.every((segment, index) => segment.number === index + 1) ? found : "gap";
}

/**
 * Read and verify the whole journal. `keyFor` returns an H2 root key by id; the
 * installation id must match every segment. Never writes.
 */
export function readJournal(dir: string, keyFor: (id: string) => RootKey | undefined, installationId: string): JournalRead {
  if (!fs.existsSync(dir)) return { status: "absent" };
  let segments;
  try {
    segments = listSegments(dir);
  } catch {
    return { status: "untrusted", problem: "the journal directory cannot be read" };
  }
  if (segments === "gap") return { status: "untrusted", problem: "a journal segment is missing" };
  if (segments.length === 0) return { status: "absent" };
  const untrusted = (problem: string): JournalRead => ({ status: "untrusted", problem });

  const entries: JournalEntry[] = [];
  const info: JournalSegment[] = [];
  let lastHash = ZERO_HASH;
  let genesisHash = "";
  let startEpoch = 0;
  let recoveryId: string | null = null;
  let genesisAt = 0;
  let tornTail: VerifiedJournal["tornTail"] = null;
  let lastSeq = 0;

  for (const [index, segment] of segments.entries()) {
    const isLast = index === segments.length - 1;
    let text: string;
    try {
      text = fs.readFileSync(segment.file, "utf8");
    } catch {
      return untrusted(`segment ${segment.number} cannot be read`);
    }
    let lines = text.split("\n");
    const complete = text.endsWith("\n");
    lines = complete ? lines.slice(0, -1) : lines;
    if (!complete) {
      if (!isLast || lines.length < 2) return untrusted(`segment ${segment.number} ends with an incomplete record`);
      const torn = lines.pop()!;
      tornTail = { file: segment.file, keepBytes: Buffer.byteLength(text, "utf8") - Buffer.byteLength(torn, "utf8") };
    }
    if (lines.length === 0) return untrusted(`segment ${segment.number} is empty`);

    // The base record names the key for the whole segment; read it before its MAC can be checked.
    let header: Record<string, unknown>;
    try {
      header = JSON.parse(lines[0]!) as Record<string, unknown>;
    } catch {
      return untrusted(`segment ${segment.number} has an unreadable first record`);
    }
    if (header?.kind !== "base" || typeof header.keyId !== "string") return untrusted(`segment ${segment.number} does not start with a base record`);
    const root = keyFor(header.keyId);
    if (!root) return untrusted(`segment ${segment.number} is signed by key ${header.keyId}, which the keyring does not hold`);
    const key = accessJournalMacKey(root);

    for (const [lineIndex, line] of lines.entries()) {
      const record = macMatches(line, key);
      if (!record) return untrusted(`a record in segment ${segment.number} fails authentication`);
      if (record.v !== 1 || record.prev !== lastHash) return untrusted(`the chain is broken in segment ${segment.number}`);
      const where = `segment ${segment.number}`;
      if (lineIndex === 0) {
        if (record.kind !== "base" || record.segment !== segment.number || record.keyId !== header.keyId) return untrusted(`${where} has a malformed base record`);
        if (record.installationId !== installationId) return untrusted(`${where} belongs to another installation`);
        if (segment.number === 1) {
          if (record.genesis !== true || !isInt(record.startEpoch) || !isInt(record.at, 1) || !(record.recoveryId === null || typeof record.recoveryId === "string")) return untrusted("the genesis record is malformed");
          genesisHash = sha256(line);
          startEpoch = record.startEpoch;
          recoveryId = record.recoveryId as string | null;
          genesisAt = record.at as number;
          lastSeq = startEpoch;
        } else if (record.genesis !== false) {
          return untrusted(`${where} claims to be a genesis`);
        }
      } else if (record.kind === "intent") {
        if (!isInt(record.seq, 1) || record.seq !== lastSeq + 1 || !JOURNAL_OPS.includes(record.op as JournalOp)
          || typeof record.targets !== "object" || record.targets === null || Array.isArray(record.targets) || !isInt(record.at, 1)) {
          return untrusted(`${where} has a malformed intent`);
        }
        const previous = entries.at(-1);
        if (previous && previous.status === "unmarked") return untrusted(`${where} has an intent after an unfinished one`);
        entries.push({ seq: record.seq, op: record.op as JournalOp, targets: record.targets as Record<string, unknown>, at: record.at, status: "unmarked" });
        lastSeq = record.seq;
      } else if (record.kind === "commit" || record.kind === "abort") {
        const previous = entries.at(-1);
        if (!previous || previous.seq !== record.seq || previous.status !== "unmarked" || !isInt(record.at, 1)) return untrusted(`${where} has a mark for no open intent`);
        previous.status = record.kind === "commit" ? "committed" : "aborted";
      } else {
        return untrusted(`${where} has a record of unknown kind`);
      }
      lastHash = sha256(line);
    }
    const bytes = tornTail?.file === segment.file ? tornTail.keepBytes : Buffer.byteLength(text, "utf8");
    info.push({ number: segment.number, keyId: header.keyId, file: segment.file, bytes });
  }
  return { status: "ok", journal: { dir, genesisHash, startEpoch, recoveryId, genesisAt, entries, lastSeq, lastHash, segments: info, tornTail } };
}

/**
 * The H2 key ids named by a journal's segment headers. Throws when one cannot be read.
 * With `allowGaps` (an archived journal) a missing segment is skipped: it names nothing
 * that is still kept.
 */
export function journalKeyIds(dir: string, options: { allowGaps?: boolean } = {}): string[] {
  if (!fs.existsSync(dir)) return [];
  const listed = options.allowGaps ? listSegmentFiles(dir) : listSegments(dir);
  if (listed === "gap") throw new JournalWriteError("a journal segment is missing");
  const segments = listed;
  const ids = new Set<string>();
  for (const segment of segments) {
    const first = fs.readFileSync(segment.file, "utf8").split("\n", 1)[0] ?? "";
    let header: Record<string, unknown>;
    try {
      header = JSON.parse(first) as Record<string, unknown>;
    } catch {
      throw new JournalWriteError(`segment ${segment.number} has an unreadable first record`);
    }
    if (header?.kind !== "base" || typeof header.keyId !== "string") throw new JournalWriteError(`segment ${segment.number} does not name its key`);
    ids.add(header.keyId);
  }
  return [...ids].sort();
}

/** Archived journals (moved aside by a recovery) in the secrets directory. */
export function archivedJournalDirs(secretsDir: string): string[] {
  if (!fs.existsSync(secretsDir)) return [];
  const prefix = `${JOURNAL_DIR_NAME}.untrusted-`;
  return fs.readdirSync(secretsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => path.join(secretsDir, entry.name)).sort();
}

export class JournalKeyUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalKeyUsageError";
  }
}

/**
 * For H2 pruning: key id → where a retained journal segment names it. The live journal
 * must verify in full under `ring` (a journal the keyring records must exist); archived
 * journals are kept as evidence and every key their segment headers name is kept too.
 * Throws JournalKeyUsageError when this cannot be established, and then no key may go.
 */
export function journalKeyUsage(secretsDir: string, ring: Keyring): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  const add = (id: string, where: string) => usage.set(id, [...(usage.get(id) ?? []), where]);
  const dir = journalDir(secretsDir);
  const read = readJournal(dir, (id) => keyById(ring, id), ring.installationId);
  if (read.status === "untrusted") {
    throw new JournalKeyUsageError(`The machine-access journal cannot be verified (${read.problem}), so the keys it uses cannot be established. Nothing was removed. Run aeolus-secrets access-status, and access-recovery if it is suspended, then prune again.`);
  }
  if (read.status === "absent" && ring.accessJournal) {
    throw new JournalKeyUsageError("The keyring records a machine-access journal that is missing, so the keys it used cannot be established. Nothing was removed. Run aeolus-secrets access-recovery first.");
  }
  if (read.status === "ok") for (const segment of read.journal.segments) add(segment.keyId, `access journal segment ${segment.number}`);
  for (const archive of archivedJournalDirs(secretsDir)) {
    let ids: string[];
    try {
      ids = journalKeyIds(archive, { allowGaps: true });
    } catch (error) {
      throw new JournalKeyUsageError(`The archived access journal ${path.basename(archive)} cannot be read (${(error as Error).message}), so the keys it names cannot be established. Nothing was removed. Keep a copy of it outside the secrets volume and remove it there, or repair it, then prune again.`);
    }
    for (const id of ids) add(id, `archived access journal ${path.basename(archive)}`);
  }
  return usage;
}

/** Remove temporary files a crash during segment creation left behind. They never become segments. */
export function cleanJournalTemporaryFiles(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) if (TEMP_FILE.test(name)) fs.rmSync(path.join(dir, name), { force: true });
}

function writeAll(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
}

/** Create a segment complete with its base line: temporary file, fsync, link (never replacing), directory fsync. */
function createSegment(dir: string, number: number, baseLine: string, fault?: (point: JournalPoint) => void): void {
  const final = path.join(dir, segmentName(number));
  const temp = path.join(dir, `.${segmentName(number).replace(".jsonl", "")}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    writeAll(fd, Buffer.from(`${baseLine}\n`, "utf8"));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fault?.("segment-temp-written");
  try {
    fs.linkSync(temp, final);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  fault?.("segment-linked");
  fsyncDirectory(dir);
}

function baseRecord(segment: number, keyId: string, installationId: string, prev: string, at: number, genesis?: { startEpoch: number; recoveryId: string | null }) {
  return genesis
    ? { v: 1, kind: "base", segment, keyId, installationId, genesis: true, startEpoch: genesis.startEpoch, recoveryId: genesis.recoveryId, at, prev }
    : { v: 1, kind: "base", segment, keyId, installationId, genesis: false, at, prev };
}

/**
 * Create a new journal (segment 1, a genesis record) in a directory that does not exist
 * or is empty. Returns the genesis hash, which the keyring records.
 */
export function createJournal(dir: string, root: RootKey, installationId: string, genesis: { startEpoch: number; recoveryId: string | null }, at: number, fault?: (point: JournalPoint) => void): string {
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((name) => SEGMENT_FILE.test(name))) {
    throw new JournalWriteError("A journal already exists; it is never replaced");
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  fsyncDirectory(path.dirname(dir));
  const line = seal(baseRecord(1, root.id, installationId, ZERO_HASH, at, genesis), accessJournalMacKey(root));
  createSegment(dir, 1, line, fault);
  return sha256(line);
}

/** Move a journal aside (never deleting it) so a new one can be started. Returns where it went. */
export function archiveJournal(dir: string, at: number): string {
  const target = `${dir}.untrusted-${new Date(at).toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  fs.renameSync(dir, target);
  fsyncDirectory(path.dirname(dir));
  return target;
}

/**
 * Appends to a verified journal. Signs with the active key; starts a new segment when the
 * active key differs from the current segment's or the segment is full.
 */
export class JournalWriter {
  private segment: JournalSegment;
  private lastHash: string;

  constructor(
    private readonly journal: VerifiedJournal,
    private readonly active: RootKey,
    private readonly keyFor: (id: string) => RootKey | undefined,
    private readonly installationId: string,
    private readonly fault?: (point: JournalPoint) => void,
  ) {
    this.segment = { ...journal.segments.at(-1)! };
    this.lastHash = journal.lastHash;
  }

  /** Discard a torn final line before the first append. */
  discardTornTail(): void {
    const torn = this.journal.tornTail;
    if (!torn) return;
    const fd = fs.openSync(torn.file, "r+");
    try {
      fs.ftruncateSync(fd, torn.keepBytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.journal.tornTail = null;
  }

  intent(seq: number, op: JournalOp, targets: Record<string, unknown>, at: number): void {
    this.append({ v: 1, kind: "intent", seq, op, targets, at });
  }

  mark(seq: number, kind: "commit" | "abort", at: number): void {
    this.append({ v: 1, kind, seq, at });
  }

  private append(record: Record<string, unknown>): void {
    try {
      this.discardTornTail();
      const rotated = this.segment.keyId !== this.active.id;
      const projected = this.segment.bytes + 600 + JSON.stringify(record).length;
      if (rotated || projected > SEGMENT_MAX_BYTES) {
        const number = this.segment.number + 1;
        const at = typeof record.at === "number" ? record.at : Date.now();
        const base = seal(baseRecord(number, this.active.id, this.installationId, this.lastHash, at), accessJournalMacKey(this.active));
        createSegment(this.journal.dir, number, base, this.fault);
        this.segment = { number, keyId: this.active.id, file: path.join(this.journal.dir, segmentName(number)), bytes: Buffer.byteLength(base, "utf8") + 1 };
        this.lastHash = sha256(base);
      }
      const root = this.keyFor(this.segment.keyId);
      if (!root) throw new JournalWriteError(`The journal key ${this.segment.keyId} is not in the keyring`);
      const line = seal({ ...record, prev: this.lastHash }, accessJournalMacKey(root));
      const buffer = Buffer.from(`${line}\n`, "utf8");
      const fd = fs.openSync(this.segment.file, "a", 0o600);
      try {
        writeAll(fd, buffer);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.segment.bytes += buffer.length;
      this.lastHash = sha256(line);
    } catch (error) {
      // A simulated crash from a test fault hook passes through as the crash it stands for.
      if (error instanceof JournalWriteError || (error as { simulatedCrash?: unknown }).simulatedCrash === true) throw error;
      throw new JournalWriteError(`The access journal could not be written (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`);
    }
  }
}
