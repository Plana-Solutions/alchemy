import assert from "node:assert/strict";
import { test } from "node:test";
import { storage } from "../dist/cloudflare/R2Workspace.js";
import { listing } from "../dist/internal/Files.js";

/** An R2 bucket in memory that pages its listings and counts its calls. */
function bucket(files: Record<string, number>, pageSize = 1000) {
  const calls = { head: 0, list: 0 };
  const uploaded = new Date("2026-12-28T10:00:00.123Z");
  const keys = Object.keys(files).sort();
  const object = (key: string) => ({ key, size: files[key], uploaded });
  return {
    calls,
    async head(key: string) {
      calls.head++;
      return key in files ? object(key) : null;
    },
    async list({ prefix = "", delimiter, cursor, limit = pageSize }: any) {
      calls.list++;
      const rows = new Set<string>();
      for (const key of keys) {
        if (!key.startsWith(prefix)) continue;
        const end = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
        rows.add(end < 0 ? key : key.slice(0, end + 1));
      }
      const all = [...rows];
      const start = Number(cursor ?? 0);
      const page = all.slice(start, start + limit);
      const isDir = (row: string) => !!delimiter && row !== prefix && row.endsWith(delimiter);
      return {
        objects: page.filter((row) => !isDir(row)).map(object),
        delimitedPrefixes: page.filter(isDir),
        truncated: start + limit < all.length,
        cursor: String(start + limit),
      };
    },
  };
}
const files: Record<string, number> = { "s/uploads/": 0, "s/uploads/empty/": 0, "s/uploads/both": 7 };
files["s/uploads/both/inner.txt"] = 1;
files["s/uploads/sub/deep/x.txt"] = 3;
for (let i = 0; i < 60; i++) files["s/uploads/page " + i + ".png"] = i;

test("a directory listing asks the bucket twice, however many files it has", async () => {
  const r2 = bucket(files);
  const body = await (await listing(storage(r2 as any, "s"), "/workspace/uploads")).json();
  assert.equal(body.entries.length, 63);
  assert.deepEqual(
    body.entries.find((e: any) => e.name === "page 7.png"),
    { kind: "file", mtime: Date.parse("2026-12-28T10:00:00.123Z"), name: "page 7.png", size: 7 },
  );
  // The directory's own stat is a head and a list. Then the names, then their details.
  assert.deepEqual(r2.calls, { head: 1, list: 3 });
});

for (const pageSize of [1000, 7, 1])
  test("statMany agrees with stat, " + pageSize + " to a page", async () => {
    const fs = storage(bucket(files, pageSize) as any, "s");
    const root = "/workspace/uploads";
    const paths = (await fs.list(root)).map((name) => root + "/" + name);
    paths.push(root + "/missing", root, "/workspace", "/", "/tmp", root + "/sub/deep/x.txt");
    paths.push(root + "/both/inner.txt", "/workspace/none/a", "/workspace/none/b", paths[0]!);
    const many = await fs.statMany!(paths);
    assert.deepEqual(many, await Promise.all(paths.map((path) => fs.stat(path))));
    assert.equal(many[paths.indexOf(root + "/both")]!.kind, "file");
  });

test("a listing still answers when the batch lookup fails", async () => {
  const fs = storage(bucket(files) as any, "s");
  fs.statMany = async () => {
    throw new Error("unavailable");
  };
  const body = await (await listing(fs, "/workspace/uploads")).json();
  assert.equal(body.entries.length, 63);
});
