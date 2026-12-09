import { createRequire } from "node:module";

const manifest = createRequire(import.meta.url)("../package.json") as { version?: unknown };
export const VERSION = typeof manifest.version === "string" && manifest.version.length > 0
  ? manifest.version
  : "0.0.0";

export function versionText(): string {
  return `QiCode v${VERSION}`;
}
