import { createRequire } from "node:module";

const manifest = createRequire(import.meta.url)("../package.json") as { version: string };
export const VERSION = manifest.version;

export function versionText(): string {
  return `QiCode v${VERSION}`;
}
