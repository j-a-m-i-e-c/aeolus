// Mirror the row budget used by DataStore.write() and DataStore.getStats().
export const ESTIMATED_BYTES_PER_RECORD = 200;

export const HISTORY_BUDGET_HELP =
  `Aeolus counts ${ESTIMATED_BYTES_PER_RECORD} bytes per record. Actual disk use can be higher. ` +
  "When the budget fills, new writes remove the oldest records across collections.";
