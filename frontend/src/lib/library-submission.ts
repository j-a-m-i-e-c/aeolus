import { API_URL } from "./env";

// getRandomValues also works on local HTTP dashboards without randomUUID.
export function newSubmissionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export interface Claim { id: string; confirmed: boolean }

// Return the claim read before the change, only after the transaction commits.
// The caller can tell whether it won by comparing the returned ID with expected,
// and can restore the exact prior claim if the server refuses the new request.
// No package data, device choices, login tokens or names are saved.
export async function librarySubmission(userId: string, libraryId: string, change?: {
  expected?: string;
  next?: Claim;
}): Promise<Claim | undefined> {
  const api = new URL(API_URL, window.location.href);
  const key = [api.origin, api.pathname, userId, libraryId];
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("aeolus-library-submissions", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("claims");
    open.onerror = () => reject(open.error);
    open.onblocked = () => {
      open.onsuccess = () => open.result.close();
      reject(new Error("Installation storage unavailable"));
    };
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<Claim | undefined>((resolve, reject) => {
      const tx = db.transaction("claims", change ? "readwrite" : "readonly", { durability: "strict" });
      const store = tx.objectStore("claims");
      let current: Claim | undefined;
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve(current);
      const read = store.get(key);
      read.onsuccess = () => {
        current = read.result;
        if (current !== undefined && (typeof current?.confirmed !== "boolean" ||
            typeof current.id !== "string" || !/^[0-9a-f]{32}$/.test(current.id))) {
          tx.abort();
          return;
        }
        // Even an empty slot must match the state the form observed.
        if (!change || current?.id !== change.expected) return;
        if (change.next === undefined) store.delete(key);
        else store.put(change.next, key);
      };
    });
  } finally {
    db.close();
  }
}
