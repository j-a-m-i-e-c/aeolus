// Both processes build the same synthetic credentials from a public test ID.
// Keep the API key's 16-character ID and 43-character secret, and the three JWT segments.
export function logSafetySentinels(runId: string) {
  if (!/^[a-f0-9]{16}$/.test(runId)) throw new Error("Expected a log safety test ID");
  return {
    PASSWORD: `Sentinel-Pw-${runId}`,
    KEY: `aeo_${runId}_test_probe_${runId}${runId}`,
    JWT: `eyJ${runId}.test_jwt_claims_${runId}.probe_signature_${runId}`,
  };
}
