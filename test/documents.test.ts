import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdirSync,
  renameSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadBusinesses } from "../src/resources/business.ts";

test("document-only businesses refresh edited and deleted sections without leaking other files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "manual.md");
  writeFileSync(
    file,
    "# Forum\n## Setup\nUse this:\n```sh\n# not a heading\nrun --v1\n```",
  );
  writeFileSync(join(root, "private.md"), "private-canary");
  const config = {
    forum: {
      name: "Forum",
      role: "Support",
      documents: { root, files: ["manual.md"] },
    },
  };
  const { search } = loadBusinesses(config, pathToFileURL(root + "/")).get(
    "forum",
  )!;
  const first = search("setup")[0];
  assert.equal(first.topic, "Forum / Setup");
  assert.equal(first.source, "manual.md:2");
  assert.match(first.answer, /```sh\n# not a heading\nrun --v1\n```/);
  assert.deepEqual(search("private-canary"), []);
  writeFileSync(file, "# Setup\nrun --v2");
  const second = search("setup")[0];
  assert.equal(second.answer, "run --v2");
  assert.notEqual(first.version, second.version);
  rmSync(file);
  assert.deepEqual(search("setup"), []);
  symlinkSync("private.md", file);
  assert.throws(() => search("private-canary"), /符号链接/);
});

test("atomic updates, parent removal and recreation affect only the owning business", (t) => {
  const root = mkdtempSync(join(tmpdir(), "business-docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configs = Object.fromEntries(
    ["alpha", "beta"].map((id) => {
      const base = join(root, id);
      mkdirSync(join(base, "docs"), { recursive: true });
      writeFileSync(
        join(base, "docs", "guide.md"),
        "# Install\n" + id + "original",
      );
      return [
        id,
        {
          name: id,
          role: "Support",
          documents: { root: base, files: ["docs/guide.md"] },
        },
      ];
    }),
  );
  const businesses = loadBusinesses(configs, pathToFileURL(root + "/"));
  const a = businesses.get("alpha")!,
    b = businesses.get("beta")!;
  const dir = join(root, "alpha", "docs"),
    path = join(dir, "guide.md");
  writeFileSync(join(dir, "new.md"), "# Install\nalphareplaced");
  renameSync(join(dir, "new.md"), path);
  assert.deepEqual(a.search("alphaoriginal"), []);
  assert.equal(a.search("install")[0].answer, "alphareplaced");
  assert.deepEqual(b.search("alphareplaced"), []);
  assert.deepEqual(a.search("betaoriginal"), []);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "formerly a directory");
  assert.deepEqual(a.search("install"), []);
  assert.equal(b.search("install")[0].answer, "betaoriginal");
  rmSync(dir);
  mkdirSync(dir);
  writeFileSync(path, "# Install\nalpharestored");
  assert.equal(a.search("install")[0].answer, "alpharestored");
});
