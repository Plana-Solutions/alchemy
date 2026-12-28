/** Where a `shell: "runner"` sandbox mounts the bucket. The shell works on a copy in `/workspace`. */
export const mountPath = "/mnt/workspace";

const state = "/var/tmp/workspace-sync";

/** Creating this file in the sandbox stops the shell command started with the same `id`. */
export const stopFile = (id: string) => state + ".stop-" + id;

const script = `# Runs one shell command on a local copy of the bucket. The bucket's mount
# cannot append, rename or link, so only changed files travel each way.
import concurrent.futures, errno, fcntl, json, os, shutil, signal, subprocess, sys, threading, time
from itertools import islice
from stat import S_ISREG

REMOTE, LOCAL, STATE = sys.argv[1:4]
CWD, SECONDS, COMMAND, STOP = sys.argv[4], float(sys.argv[5]), sys.argv[6], sys.argv[7]
SKIP = {"node_modules", ".venv", "__pycache__"}


def version(path):
    s = os.stat(path)
    if S_ISREG(s.st_mode):
        # Only size and mtime travel in state. The remaining fields identify
        # a replacement or edit between this scan and a copy or unlink.
        return [s.st_size, s.st_mtime_ns, s.st_dev, s.st_ino, s.st_ctime_ns]


def files(root):
    found = {}
    for base, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP]
        directory = os.path.relpath(base, root)
        prefix = "" if directory == "." else directory + os.sep
        for name in names:
            try:
                current = version(os.path.join(base, name))
            except OSError:
                continue
            if current is not None:
                found[prefix + name] = current
    return found


def stat(root, rel):
    try:
        return version(os.path.join(root, rel))
    except FileNotFoundError:
        return None


def unchanged(now, seen):
    # The bucket's mount drops a file's milliseconds once its listing has expired.
    return now is not None and now[0] == seen[0] and now[1] in (seen[1], seen[1] // 10**9 * 10**9)


def copy(rel, source, target, expected):
    src = os.path.join(source, rel)
    out = os.path.join(target, rel)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    # Other commands run outside the sync lock. Recheck only paths we act on.
    if version(src) != expected:
        raise OSError(errno.EAGAIN, "file changed during sync", src)
    shutil.copyfile(src, out)
    s = os.stat(out)
    return [s.st_size, s.st_mtime_ns]


def remove(root, rel, expected):
    path = os.path.join(root, rel)
    try:
        if version(path) == expected:
            os.unlink(path)
    except FileNotFoundError:
        pass


def each(work, items):
    with concurrent.futures.ThreadPoolExecutor(16) as pool:
        return list(pool.map(work, items))


def state_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj


def valid_stamp(value):
    if not isinstance(value, list) or len(value) != 2:
        return False
    size, mtime = value
    return type(size) is int and size >= 0 and type(mtime) is int


class Sync:
    def __init__(self, *, require_state=False):
        self.require_state = require_state

    def __enter__(self):
        self.snapshot = None
        self.unchanged = False
        os.makedirs(LOCAL, exist_ok=True)
        self.lock = open(STATE + ".lock", "ab", buffering=0)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX)
            # A previous holder may have initialized the workspace while we waited.
            self.initialized = os.fstat(self.lock.fileno()).st_size > 0
            if self.require_state:
                self.mark_initialized()
            self.state = self.load()
        except BaseException:
            self.lock.close()
            raise
        return self.state

    def load(self):
        # Treating a read failure as a fresh workspace would overwrite pending
        # local edits on pull and forget pending deletions on push.
        try:
            f = open(STATE)
        except FileNotFoundError as error:
            if self.initialized:
                raise FileNotFoundError(errno.ENOENT, "missing workspace sync state", STATE) from error
            return {}
        # Validate the entire snapshot before either phase can modify files or
        # replace the state. A partial record can look like a changed file.
        try:
            with f:
                text = f.read()
            state = json.loads(text, object_pairs_hook=state_object)
            if not isinstance(state, dict):
                raise ValueError("expected a file map")
            invalid_parts = {"", ".", ".."}
            for rel, entry in state.items():
                if chr(0) in rel or not invalid_parts.isdisjoint(rel.split("/")):
                    raise ValueError("invalid relative path")
                if not rel.isascii():
                    os.fsencode(rel)  # Reject names the filesystem cannot represent.
                if (not isinstance(entry, dict) or len(entry) != 2 or
                        not valid_stamp(entry.get("local")) or not valid_stamp(entry.get("remote"))):
                    raise ValueError(f"invalid metadata for {rel!r}")
            # Only retain a bounded copy of this phase's validated input.
            if len(text) <= 4 * 1024 * 1024 and text.isascii():
                self.snapshot = text
            # A valid legacy snapshot also proves initialization, even if the
            # first sync after an upgrade stops before saving.
            self.mark_initialized()
            return state
        except ValueError as error:
            raise ValueError(f"invalid workspace sync state in {STATE}") from error

    def __exit__(self, *_):
        with self.lock:
            try:
                self.save()
            except BaseException:
                try:
                    os.unlink(STATE + ".new")
                except OSError:
                    pass
                raise

    def save(self):
        with open(STATE + ".new", "w") as f:
            if self.unchanged and self.snapshot is not None:
                # Bound the text writer's temporary encoded buffers too.
                for start in range(0, len(self.snapshot), 65536):
                    f.write(self.snapshot[start:start + 65536])
            else:
                # Keep the fast JSON encoder without materializing the entire state twice.
                entries = iter(self.state.items())
                f.write("{")
                separator = ""
                while batch := dict(islice(entries, 256)):
                    f.write(separator)
                    f.write(json.dumps(batch)[1:-1])
                    separator = ", "
                f.write("}")
        os.replace(STATE + ".new", STATE)
        self.mark_initialized()

    def mark_initialized(self):
        # An empty lock is valid on first use and in older workspaces. Only
        # record a completed atomic save so an interrupted setup can retry.
        if not self.initialized:
            if self.lock.write(b"1") != 1:
                raise OSError(errno.EIO, "could not mark workspace sync state")
            self.initialized = True


def pull():
    sync = Sync()
    with sync as state:
        remote = files(REMOTE)
        # Only remote deletions need a pre-fetch snapshot to protect local edits.
        deleted = [r for r in state if r not in remote]
        local = files(LOCAL) if deleted else {}

        def fetch(rel):
            state[rel] = {"remote": remote[rel][:2], "local": copy(rel, REMOTE, LOCAL, remote[rel])}

        changed = [r for r in remote if state.get(r, {}).get("remote") != remote[r][:2]]
        if not changed and not deleted:
            sync.unchanged = True
            return
        each(fetch, changed)
        for rel in deleted:
            if rel in local and local[rel][:2] == state[rel]["local"]:
                remove(LOCAL, rel, local[rel])
            del state[rel]


def push():
    # Pull already committed a snapshot before starting the command.
    sync = Sync(require_state=True)
    with sync as state:
        local = files(LOCAL)

        def send(rel):
            try:
                now = stat(REMOTE, rel)
                # Someone else saved this file later. The next pull brings theirs.
                if now and now[:2] != state.get(rel, {}).get("remote") and now[1] > local[rel][1]:
                    return
                state[rel] = {"local": local[rel][:2], "remote": copy(rel, LOCAL, REMOTE, local[rel])}
            except OSError as error:
                return f"{rel}: {error.strerror}"

        changed = [r for r in local if state.get(r, {}).get("local") != local[r][:2]]
        # If every local file matched, equal counts rule out deletions too.
        if not changed and len(local) == len(state):
            sync.unchanged = True
            return
        failed = [f for f in each(send, changed) if f]
        for rel in [r for r in state if r not in local]:
            now = stat(REMOTE, rel)
            if unchanged(now, state[rel]["remote"]):
                remove(REMOTE, rel, now)
            del state[rel]
    for line in failed:
        print("workspace: not saved, " + line, file=sys.stderr)


def kill(pid, session):
    try:
        if os.getsid(pid) == session:
            os.kill(pid, signal.SIGKILL)
            return True
    except ProcessLookupError:
        pass


def stop(command):
    while not os.path.exists(STOP):
        time.sleep(0.2)
    # Programs such as timeout leave the process group but stay in the session.
    for _ in range(20):
        if not [p for p in os.listdir("/proc") if p.isdigit() and kill(int(p), command.pid)]:
            break
        time.sleep(0.05)


pull()
sys.stdout.flush()
if os.path.exists(STOP):
    sys.exit(143)
command = subprocess.Popen(
    ["timeout", "-k", "5", str(SECONDS), "bash", "-c", COMMAND], cwd=CWD, start_new_session=True
)
watcher = threading.Thread(target=stop, args=(command,), daemon=True)
if STOP:
    watcher.start()
code = command.wait()
if os.path.exists(STOP):
    watcher.join()
push()
sys.exit(code if code >= 0 else 128 - code)
`;

/** Run one shell command between two syncs of the workspace. A stopped command keeps the files it wrote. */
export const syncedShell = (command: string, cwd: string, timeoutMs: number, id?: string) =>
  [
    "python3",
    "-c",
    script,
    mountPath,
    "/workspace",
    state,
    cwd,
    String(timeoutMs / 1000),
    command,
    id ? stopFile(id) : "",
  ] as const;

/** Prints an image as base64, within the size Claude Code sends. Needs Pillow. */
export const shrinkImage = `# Bounds an image as Claude Code does, here because a Worker lacks the memory.
import base64, io, sys
from PIL import Image

EDGE, BYTES, PATCH, PATCHES = 2000, 500_000, 28, 4784
Image.MAX_IMAGE_PIXELS = None
data = open(sys.argv[1], "rb").read()


def fit(width, height):
    edge = min(max(width, height), EDGE)
    while True:
        size = [max(1, round(side * edge / max(width, height))) for side in (width, height)]
        if -(-size[0] // PATCH) * -(-size[1] // PATCH) <= PATCHES:
            return tuple(size)
        edge -= 1


def encode(image, **options):
    out = io.BytesIO()
    image.save(out, **options)
    return out.getvalue()


def shrink(data):
    image = Image.open(io.BytesIO(data))
    size = fit(*image.size)
    if size == image.size and len(data) <= BYTES:
        return data
    if size != image.size and image.format == "JPEG":
        image.draft("RGB", size)
    if image.mode not in ("L", "RGB"):
        rgba = image.convert("RGBA")
        image = Image.new("RGB", rgba.size, "white")
        image.paste(rgba, mask=rgba.getchannel("A"))
    if size != image.size:
        image = image.resize(size, Image.LANCZOS)
    result = encode(image, format="PNG")
    for quality in (90, 80, 60, 40, 20, 10):
        if len(result) <= BYTES:
            break
        result = encode(image, format="JPEG", quality=quality)
    return result


try:
    data = shrink(data)
except Image.UnidentifiedImageError:
    pass
print(base64.b64encode(data).decode(), end="")
`;
