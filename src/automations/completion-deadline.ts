/**
 * Wait for Logic and then for any commands issued without awaiting them.
 * Between sequential actions the set can briefly be empty, so the body must
 * settle first. The caller captures body errors separately from deadline expiry.
 */
export async function completedBeforeDeadline(
  bodies: Promise<unknown>,
  inFlight: ReadonlySet<Promise<unknown>>,
  deadline: number,
): Promise<boolean> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), Math.ceil(remaining));
  });
  // A busy host may service a promise before a timer that's already due.
  const timely = () => performance.now() < deadline;
  try {
    if (!await Promise.race([bodies.then(timely), expired])) return false;
    while (inFlight.size > 0) {
      const settled = Promise.allSettled(inFlight).then(timely);
      if (!await Promise.race([settled, expired])) return false;
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}
