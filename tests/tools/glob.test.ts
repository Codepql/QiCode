import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ReadFileTool } from "../../src/tools/read-file.js";
import { EditFileTool } from "../../src/tools/edit-file.js";
import { WriteFileTool } from "../../src/tools/write-file.js";
import { GrepTool } from "../../src/tools/grep.js";
import { GlobTool } from "../../src/tools/glob.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function createTempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "qicode-glob-"));
  tempDirs.push(path);
  return path;
}

describe("GlobTool", () => {
  it("finds files and sorts newer files first", async () => {
    const workDir = await createTempDir();
    await mkdir(join(workDir, "src"));
    const older = join(workDir, "src", "older.ts");
    const newer = join(workDir, "src", "newer.ts");
    await writeFile(older, "older", "utf8");
    await writeFile(newer, "newer", "utf8");
    await utimes(older, new Date(1_000), new Date(1_000));
    await utimes(newer, new Date(2_000), new Date(2_000));

    const result = await new GlobTool().execute(
      { pattern: "**/*.ts", path: "." },
      { workDir },
    );

    expect(result).toEqual({ output: "src/newer.ts\nsrc/older.ts", isError: false });
  });

  it("confines explicit bases, static patterns and recursive discovery", async () => {
    const workDir = await createTempDir();
    const other = await createTempDir();
    await writeFile(join(other, "sample.txt"), "fixture");
    await symlink(other, join(workDir, "linked"), process.platform === "win32" ? "junction" : "dir");
    await symlink(join(other, "absent"), join(workDir, "dangling"), process.platform === "win32" ? "junction" : "dir");
    const glob = new GlobTool();
    expect((await new WriteFileTool().execute({ file_path: "dangling/note.txt", content: "text" }, { workDir })).isError).toBe(true);
    for (const args of [{ pattern: "*.txt", path: other }, { pattern: "../*.txt" },
      { pattern: "linked/*.txt" }, { pattern: "linked/sample.txt" }]) {
      expect((await glob.execute(args, { workDir })).isError).toBe(true);
    }
    const ctx = { workDir };
    expect((await new ReadFileTool().execute({ file_path: "linked/sample.txt" }, ctx)).isError).toBe(true);
    expect((await new EditFileTool().execute({ file_path: "linked/sample.txt", old_string: "fixture", new_string: "updated" }, ctx)).isError).toBe(true);
    expect((await new WriteFileTool().execute({ file_path: "linked/new.txt", content: "text" }, ctx)).isError).toBe(true);
    expect((await new GrepTool().execute({ path: "linked", pattern: "fixture" }, ctx)).isError).toBe(true);
    expect(await glob.execute({ pattern: "**/*.txt" }, { workDir })).toEqual({ output: "No files matched the pattern.", isError: false });
  });

  it("skips dependency and build directories", async () => {
    const workDir = await createTempDir();
    await mkdir(join(workDir, "node_modules"));
    await mkdir(join(workDir, "src"));
    await writeFile(join(workDir, "node_modules", "hidden.ts"), "hidden", "utf8");
    await writeFile(join(workDir, "src", "visible.ts"), "visible", "utf8");

    const result = await new GlobTool().execute({ pattern: "**/*.ts" }, { workDir });

    expect(result.output).toContain("src/visible.ts");
    expect(result.output).not.toContain("node_modules");
  });

  it("returns a successful empty result when nothing matches", async () => {
    const workDir = await createTempDir();

    const result = await new GlobTool().execute({ pattern: "**/*.tsx" }, { workDir });

    expect(result).toEqual({ output: "No files matched the pattern.", isError: false });
  });
});
