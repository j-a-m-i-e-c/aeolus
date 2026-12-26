// Docker and the hosted release gate both run this as a standalone Node program.
// Use only built-ins so the same probe can be piped into an older release image.
import { get } from "node:http";

const port = process.env.PORT || "3001";
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) process.exit(1);

// Bound the entire request, including DNS and a slow body, inside Docker's 5s limit.
setTimeout(() => process.exit(1), 4000);
const request = get({ hostname: "localhost", port: Number(port), path: "/api/health", agent: false }, response => {
  if (response.statusCode < 200 || response.statusCode >= 300) process.exit(1);
  response.on("error", () => process.exit(1));
  response.on("end", () => process.exit(response.complete ? 0 : 1));
  response.resume();
});
request.on("error", () => process.exit(1));
