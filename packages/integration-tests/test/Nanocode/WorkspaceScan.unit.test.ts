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
original = open
def fail_read(path, *args, **kwargs):
    f = original(path, *args, **kwargs)
    if path == STATE:
        read = f.read
        def fail(*args):
            read(1)
            raise OSError(errno.EIO, "state read failed")
        f.read = fail
    return f
open = fail_read
try:
    pull()
except OSError as error:
    assert error.errno == errno.EIO
else:
    raise AssertionError("pull ignored a state read failure")
assert state.read_bytes() == previous
assert (local / "file").read_text() == "unsaved edit"
open = original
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

    test("missing state after initialization preserves pending edits and deletions", () => {
      check(`
(remote / "file").write_text("original")
(remote / "gone").touch()
pull()
previous = state.read_bytes()
(local / "file").write_text("pending edit")
(local / "gone").unlink()
state.unlink()
for phase in (pull, push, pull):
    try:
        phase()
    except FileNotFoundError as error:
        assert "missing workspace sync state" in str(error)
        with open(STATE + ".lock") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    else:
        raise AssertionError("lost state was treated as first use")
    assert not state.exists()
    assert (local / "file").read_text() == "pending edit"
    assert not (local / "gone").exists()
    assert (remote / "file").read_text() == "original"
    assert (remote / "gone").exists()
state.write_bytes(previous)
pull()
push()
assert (remote / "file").read_text() == "pending edit"
assert not (remote / "gone").exists()
`);
    });

    test("a failed first save can retry with an empty lock", () => {
      check(`
replace = os.replace
def fail(src, dst):
    raise OSError("first save failed")
os.replace = fail
try:
    pull()
except OSError as error:
    assert str(error) == "first save failed"
else:
    raise AssertionError("expected first save failure")
assert not state.exists() and not (root / "state.new").exists()
os.replace = replace
pull()
assert json.loads(state.read_bytes()) == {}
push()
`);
    });

    test("push requires the pull snapshot even when the lock file also disappeared", () => {
      check(`
pull()
(local / "new").write_text("pending")
state.unlink()
(root / "state.lock").unlink()
for phase in (push, pull):
    try:
        phase()
    except FileNotFoundError:
        pass
    else:
        raise AssertionError("accepted a missing snapshot")
assert not state.exists() and not (remote / "new").exists()
assert (local / "new").read_text() == "pending"
`);
    });

    test("truncated state on restart leaves pending edits and deletions recoverable", () => {
      check(`
(remote / "file").write_text("original")
(remote / "gone").touch()
pull()
previous = state.read_bytes()
(local / "file").write_text("pending edit")
(local / "gone").unlink()
state.write_bytes(previous[:-1])
try:
    pull()
except ValueError as error:
    assert "invalid workspace sync state" in str(error)
    with open(STATE + ".lock") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
else:
    raise AssertionError("pull accepted truncated state")
assert state.read_bytes() == previous[:-1]
assert (local / "file").read_text() == "pending edit"
assert not (local / "gone").exists()
state.write_bytes(previous)
pull()
push()
assert (remote / "file").read_text() == "pending edit"
assert not (remote / "gone").exists()
`);
    });

    test("invalid records stop both phases before any transfers or state writes", () => {
      check(`
(remote / "file").write_text("original")
(local / "file").write_text("pending edit")
pair = [0, -1]
entry = {"remote": pair, "local": pair}
record = json.dumps(entry)
invalid = [
    b"", bytes([255]), b"null", b"[]",
    ('{"a": ' + record + ', "a": ' + record + '}').encode(),
    json.dumps({"../other": entry}).encode(),
    json.dumps({"late": {"local": pair}}).encode(),
    json.dumps({"late": {"remote": pair}}).encode(),
]
for value in [None, "bad", [], [1], [1, 2, 3], [True, 1], [-1, 1], [1, 0.5]]:
    invalid.append(json.dumps({"late": {"local": value, "remote": pair}}).encode())
for phase in (pull, push):
    for data in invalid:
        state.write_bytes(data)
        try:
            phase()
        except ValueError as error:
            assert "invalid workspace sync state" in str(error)
        else:
            raise AssertionError("accepted invalid state")
        assert state.read_bytes() == data and not (root / "state.new").exists()
        assert (local / "file").read_text() == "pending edit"
        assert (remote / "file").read_text() == "original"
`);
    });

    test("first run and legacy size and timestamp pairs preserve later edits", () => {
      check(`
(remote / "file").touch()
pull()
assert (local / "file").exists()
prior = {"file": {
    "remote": [0, (remote / "file").stat().st_mtime_ns],
    "local": [0, (local / "file").stat().st_mtime_ns],
}}
state.write_text(json.dumps(prior))
(root / "state.lock").write_bytes(b"")
(local / "file").write_text("pending")
pull()
assert json.loads(state.read_text()) == prior
push()
assert (remote / "file").read_text() == "pending"
assert (root / "state.lock").stat().st_size == 1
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

    test("unchanged phases replace validated state without encoding it again", () => {
      check(`
(remote / "β").write_text("original")
pull()
previous = state.read_bytes()
replace = os.replace
writes = []
def record(src, dst):
    writes.append(Path(src).read_bytes())
    replace(src, dst)
def fail(*args):
    raise AssertionError("encoded unchanged state")
os.replace, json.dumps = record, fail
pull()
push()
assert writes == [previous, previous]
state.write_bytes(previous[:-1])
try:
    push()
except ValueError as error:
    assert "invalid workspace sync state" in str(error)
else:
    raise AssertionError("push reused stale state")
assert state.read_bytes() == previous[:-1] and len(writes) == 2
`);
    });

    test("equal file counts do not hide replacements in either phase", () => {
      check(`
(remote / "a").write_text("original")
pull()
(remote / "a").rename(remote / "b")
pull()
assert set(json.loads(state.read_bytes())) == {"b"}
assert not (local / "a").exists()
(local / "b").rename(local / "c")
push()
assert set(json.loads(state.read_bytes())) == {"c"}
assert not (remote / "b").exists()
assert (remote / "c").read_text() == "original"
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
