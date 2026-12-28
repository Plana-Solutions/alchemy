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
    def replace_after_scan(directory, target, symlink=False):
        def replaced(path):
            snapshot = scan(path)
            if path == str(directory):
                path = target / "file"
                old = path.stat()
                edit = root / "edit"
                edit.write_text("replacement")
                os.utime(edit, ns=(old.st_atime_ns, old.st_mtime_ns))
                if symlink:
                    (root / "link").symlink_to(edit)
                    edit = root / "link"
                edit.replace(path)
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
    test("a remote deletion preserves a same-size local replacement with the same mtime", () => {
      check(`
(remote / "file").write_text("old content")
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

    test("a source swapped for a symlink with matching metadata is retried", () => {
      check(`
(remote / "file").write_text("old content")
files = replace_after_scan(remote, remote, symlink=True)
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

    test("a failed state read on restart preserves edits from an interrupted command", () => {
      check(`
(remote / "file").write_text("original")
pull()
(local / "file").write_text("unsaved edit")
previous = state.read_bytes()
load = json.load
def fail(f):
    f.read(1)
    raise OSError(errno.EIO, "state read failed")
json.load = fail
try:
    pull()
except OSError as error:
    assert error.errno == errno.EIO
else:
    raise AssertionError("pull ignored a state read failure")
assert state.read_bytes() == previous
assert (local / "file").read_text() == "unsaved edit"
json.load = load
pull()
push()
assert (remote / "file").read_text() == "unsaved edit"
`);
    });

    test("an unreadable state on push keeps a pending deletion for retry", () => {
      check(`
(remote / "file").write_text("original")
pull()
(local / "file").unlink()
previous = state.read_bytes()
original = open
def deny(path, *args, **kwargs):
    if path == STATE:
        raise PermissionError("state unavailable")
    return original(path, *args, **kwargs)
open = deny
try:
    push()
except PermissionError:
    with original(STATE + ".lock") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
else:
    raise AssertionError("push ignored a state open failure")
assert state.read_bytes() == previous
assert (remote / "file").read_text() == "original"
open = original
pull()
push()
assert not (remote / "file").exists()
assert not (local / "file").exists()
`);
    });

    test("failed state replacement preserves the previous state and releases the lock", () => {
      check(`
state.write_text("{}")
def fail(src, dst):
    raise OSError("replace failed")
os.replace = fail
sync = Sync()
try:
    with sync as entries:
        entries["file"] = {}
except OSError as error:
    assert str(error) == "replace failed"
else:
    raise AssertionError("expected state write failure")
assert state.read_text() == "{}"
assert not (root / "state.new").exists()
with open(STATE + ".lock") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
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
