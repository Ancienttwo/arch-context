import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { createOwnedScratchDir, reapOrphanedScratchDirs } from "../src/scratch-dir";

const PREFIX = "archctx-verify-";

function withParent<T>(run: (parent: string) => T | Promise<T>): Promise<T> {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "archctx-scratch-dir-")));
  return Promise.resolve(run(parent)).finally(() => rmSync(parent, { recursive: true, force: true }));
}

describe("owned scratch directories", () => {
  test("a new directory carries this PID", async () => {
    await withParent((parent) => {
      const dir = createOwnedScratchDir(parent, PREFIX);
      expect(basename(dir)).toMatch(new RegExp(`^${PREFIX}${process.pid}-[A-Za-z0-9]{6}$`));
    });
  });

  test("the sweep removes only this prefix's directories whose owner PID is gone", async () => {
    await withParent((parent) => {
      const dead = join(parent, `${PREFIX}111-abcDEF`);
      mkdirSync(join(dead, ".codegraph"), { recursive: true });
      writeFileSync(join(dead, ".codegraph", "codegraph.db"), "copy");
      const live = join(parent, `${PREFIX}222-abcDEF`);
      const own = join(parent, `${PREFIX}${process.pid}-abcDEF`);
      const legacy = join(parent, `${PREFIX}abcDEF`);
      const otherPrefix = join(parent, "archctx-snapshot-111-abcDEF");
      for (const dir of [live, own, legacy, otherPrefix]) mkdirSync(dir);
      const target = join(parent, "target");
      mkdirSync(target);
      symlinkSync(target, join(parent, `${PREFIX}333-abcDEF`));

      expect(reapOrphanedScratchDirs(parent, PREFIX, (pid) => pid === 222)).toBe(1);
      expect(existsSync(dead)).toBe(false);
      expect(readdirSync(parent).sort()).toEqual([
        "archctx-snapshot-111-abcDEF",
        `${PREFIX}222-abcDEF`,
        `${PREFIX}333-abcDEF`,
        `${PREFIX}${process.pid}-abcDEF`,
        `${PREFIX}abcDEF`,
        "target"
      ].sort());
    });
  });

  test("an unreadable parent sweeps nothing and does not throw", () => {
    expect(reapOrphanedScratchDirs(join(tmpdir(), "archctx-scratch-dir-absent", "missing"), PREFIX)).toBe(0);
  });

  test("the next directory removes the one a SIGKILL left behind", async () => {
    await withParent(async (parent) => {
      const script = `import { createOwnedScratchDir } from ${JSON.stringify(join(import.meta.dir, "../src/scratch-dir.ts"))};
console.log(createOwnedScratchDir(process.env.SCRATCH_PARENT, ${JSON.stringify(PREFIX)}));
setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ["-e", script], { env: { ...process.env, SCRATCH_PARENT: parent }, stdio: ["ignore", "pipe", "inherit"] });
      const [left] = await once(createInterface({ input: child.stdout! }), "line") as [string];
      expect(existsSync(left)).toBe(true);

      // The owner is still running: its directory stays.
      createOwnedScratchDir(parent, PREFIX);
      expect(existsSync(left)).toBe(true);

      child.kill("SIGKILL");
      await once(child, "exit");
      const next = createOwnedScratchDir(parent, PREFIX);
      expect(existsSync(left)).toBe(false);
      expect(existsSync(next)).toBe(true);
    });
  });
});
