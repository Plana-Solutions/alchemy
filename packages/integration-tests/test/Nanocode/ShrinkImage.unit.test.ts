import { shrinkImage } from "@alchemy.run/nanocode/Cloudflare/WorkspaceSync";
import { describe, expect, test } from "@alchemy.run/test";

describe.skipIf(!Bun.which("python3"))(
  "Nanocode image shrinking",
  { tags: ["unit", "provider:nanocode"] },
  () => {
    test("stops oversized encodings, accepts the exact limit and keeps the last JPEG", () => {
      // Supply a chunked encoder so the boundary is deterministic without installing Pillow.
      const child = Bun.spawnSync([
        "python3",
        "-c",
        `
import base64, contextlib, io, sys, types

def save(out, format, quality=None):
    attempts.append((format, quality))
    out.write(b"x" * 500_000)
    if quality == selected:
        return
    out.write(b"y")
    if quality != 10:
        raise AssertionError("continued encoding an oversized candidate")

image = types.SimpleNamespace(size=(1, 1), mode="RGB", save=save)
Image = types.SimpleNamespace(open=lambda _: image, UnidentifiedImageError=ValueError)
sys.modules["PIL"] = types.SimpleNamespace(Image=Image)
for selected, qualities in [(None, []), (80, [90, 80]), ("oversized", [90, 80, 60, 40, 20, 10])]:
    attempts = []
    with contextlib.redirect_stdout(io.StringIO()) as stdout:
        exec(sys.argv[1], {"open": lambda *_: io.BytesIO(b"z" * 500_001)})
    assert attempts == [("PNG", None)] + [("JPEG", q) for q in qualities]
    expected = b"x" * 500_000 + (b"y" if selected == "oversized" else b"")
    assert base64.b64decode(stdout.getvalue()) == expected
`,
        shrinkImage,
      ]);
      expect(child.stderr.toString()).toBe("");
      expect(child.exitCode).toBe(0);
    });
  },
);
