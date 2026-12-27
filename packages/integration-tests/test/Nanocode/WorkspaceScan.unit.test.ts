import { syncedShell } from "@alchemy.run/nanocode/Cloudflare/WorkspaceSync";
import { describe, expect, test } from "@alchemy.run/test";

// Run just the sync phases so a replacement can land deterministically after a scan.
const check = (body: string) => {
  const [python, , script] = syncedShell("true", "/", 5000);
  const child = Bun.spawnSync([
    python,
    "-c",
    `
import sys, tempfile
from pathlib import Path
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    remote, local, state = root / "remote", root / "local", root / "state"
    remote.mkdir()
    local.mkdir()
    definitions, test = sys.argv[1:]
    sys.argv = ["sync", str(remote), str(local), str(state), tmp, "5", "true", ""]
    exec(definitions)
    scan = files
    def replace_after_scan(directory, target):
        def replaced(path):
            snapshot = scan(path)
            if path == str(directory):
                (root / "edit").write_text("replacement")
                (root / "edit").replace(target / "file")
            return snapshot
        return replaced
    exec(test)
`,
    script.split("\npull()\n")[0]!,
    body,
  ]);
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
};

describe.skipIf(process.platform === "win32" || !Bun.which("python3"))(
  "Nanocode workspace sync",
  { tags: ["unit", "provider:nanocode"] },
  () => {
    test("a remote deletion does not unlink a replacement made after the local scan", () => {
      check(`
(remote / "file").write_text("original")
pull()
(remote / "file").unlink()
files = replace_after_scan(local, local)
pull()
assert (local / "file").read_text() == "replacement"
`);
    });

    test("a local deletion does not unlink a newer remote file", () => {
      check(`
(remote / "file").write_text("original")
pull()
(local / "file").unlink()
files = replace_after_scan(local, remote)
push()
assert (remote / "file").read_text() == "replacement"
`);
    });

    test("a replaced source cannot be saved with stale metadata", () => {
      check(`
(remote / "file").write_text("original")
files = replace_after_scan(remote, remote)
try:
    pull()
except BlockingIOError:
    pass
else:
    raise AssertionError("pull accepted stale metadata")
assert not (local / "file").exists()
assert json.loads(state.read_text()) == {}
files = scan
pull()
assert (local / "file").read_text() == "replacement"
`);
    });

    test("both phases replace valid state across multiple batches", () => {
      check(`
for i in range(513):
    (remote / f"β {i}").touch()
replace, dumps = os.replace, json.dumps
writes = []
def bounded(batch):
    assert len(batch) < 512
    return dumps(batch)
json.dumps = bounded
def record(src, dst):
    data = Path(src).read_text()
    entries = json.loads(data)
    assert data == dumps(entries)
    writes.append(len(entries))
    replace(src, dst)
os.replace = record
pull()
(local / "β 0").unlink()
push()
assert writes == [513, 512]
assert not (remote / "β 0").exists()
`);
    });
  },
);
