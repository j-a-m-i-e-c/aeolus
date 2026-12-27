// Mirror the default API policy in src/api/middleware/rate-limiter.ts.
// Share only the settings. Each Express app needs its own limiter and counters.
export const TEST_API_RATE_LIMIT = {
  windowMs: 60_000,
  max: 1_000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later" },
};
