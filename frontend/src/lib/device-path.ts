/** Pass the literal registry ID. Only the HTTP path needs escaping. */
export function devicePath(id: string): string {
  // URL parsers remove dot segments even when the dots are percent-encoded.
  if (!id || id === "." || id === "..") {
    throw new Error("Cannot address this device ID as a URL path segment");
  }
  return `/api/devices/${encodeURIComponent(id)}`;
}
