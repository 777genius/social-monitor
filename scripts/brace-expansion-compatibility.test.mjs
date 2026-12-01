import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const minimatch3 = require("minimatch");
const globRequire = createRequire(require.resolve("glob"));
const minimatch9 = globRequire("minimatch").minimatch;
const TestExclude = require("test-exclude");

test("legacy minimatch consumers handle braces, dotfiles and exclusions", () => {
  for (const match of [minimatch3, minimatch9]) {
    assert.equal(match("src/a.js", "src/*.{js,ts}"), true);
    assert.equal(match("src/a.txt", "src/*.{js,ts}"), false);
    assert.equal(match("src/.hidden.js", "src/*.js"), false);
    assert.equal(match("src/.hidden.js", "src/*.js", { dot: true }), true);
  }
});

test("coverage discovery handles multiple extensions and negative filters", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "TEST-brace-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of ["src/a.js", "src/.hidden.js", "src/a.test.js", "src/deep/a b.ts", "node_modules/pkg/index.js"]) {
    const target = path.join(root, file); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, "export const x = 1;\n");
  }
  const selector = new TestExclude({ cwd: root, extension: [".js", ".ts"],
    include: ["src/**/*.{js,ts}"], exclude: ["**/*.test.js"] });
  const expected = ["src/.hidden.js", "src/a.js", "src/deep/a b.ts"].sort();
  assert.deepEqual(selector.globSync().sort(), expected);
  assert.deepEqual((await selector.glob()).sort(), expected);
  for (const file of ["src/a.test.js", "node_modules/pkg/index.js", "../outside.js"]) {
    assert.equal(selector.shouldInstrument(path.resolve(root, file)), false);
  }
});
