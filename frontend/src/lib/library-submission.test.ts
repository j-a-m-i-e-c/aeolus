import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { librarySubmission, newSubmissionId } from "./library-submission";

beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); });
afterEach(() => { vi.unstubAllGlobals(); });

it("coordinates competing claims and cannot release or replace another tab's newer claim", async () => {
  const claim = (id: string, expected?: string) => librarySubmission("one", "lib", { expected, next: { id, confirmed: false } });
  const ids = [newSubmissionId(), newSubmissionId()];
  const observed = await Promise.all(ids.map(id => claim(id)));
  const winner = await librarySubmission("one", "lib");
  expect(ids).toContain(winner?.id);
  expect(observed).toEqual(ids.map(id => id === winner?.id ? undefined : winner));
  expect(await librarySubmission("two", "lib")).toBeUndefined();
  expect(await librarySubmission("one", "other")).toBeUndefined();

  const copy = newSubmissionId();
  expect(await claim(copy, winner?.id)).toEqual(winner);
  expect((await claim(newSubmissionId(), winner?.id))?.id).toBe(copy);
  // A late refusal must neither erase the new claim nor restore an older one.
  await librarySubmission("one", "lib", { expected: winner?.id });
  await librarySubmission("one", "lib", { expected: winner?.id, next: { id: newSubmissionId(), confirmed: true } });
  expect((await librarySubmission("one", "lib"))?.id).toBe(copy);
  await librarySubmission("one", "lib", { expected: copy });
  expect(await librarySubmission("one", "lib")).toBeUndefined();
});

it("does not let an older form claim a now-empty slot", async () => {
  await librarySubmission("one", "lib", { expected: newSubmissionId(), next: { id: newSubmissionId(), confirmed: false } });
  expect(await librarySubmission("one", "lib")).toBeUndefined();
});
