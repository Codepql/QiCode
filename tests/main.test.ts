import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { versionText } from "../src/main.js";
import { VERSION } from "../src/version.js";

describe("versionText", () => {
  it("matches package.json version as the single source of truth", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it("returns the current QiCode version without printing during import", () => {
    expect(versionText()).toBe(`QiCode v${VERSION}`);
  });
});
