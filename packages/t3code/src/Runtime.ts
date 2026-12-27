/** A trusted, locally built T3 distribution. The digest identifies the entire
 * archive, including the matching web client and native dependencies. */
export interface Runtime {
  readonly version: "0.1.17";
  readonly target: "linux-x64";
  readonly archive: string;
  readonly sha256: string;
}

/** Compiled into the server. Startup runs once after T3 acquires its home.
 * Returning a finalizer ties cleanup to the server's Effect scope. */
export interface ServerExtension {
  readonly start: (server: {
    readonly home: string;
    readonly version: "0.1.17";
  }) => Promise<void | (() => Promise<void>)>;
}

/** Resolve an archive beside a trusted build manifest, including after moving
 * the pair to another machine. The App checks the archive against the digest. */
export async function readRuntime(manifest: string): Promise<Runtime> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const data = JSON.parse(await fs.readFile(manifest, "utf8"));
  if (
    data?.version !== "0.1.17" ||
    data.target !== "linux-x64" ||
    typeof data.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(data.sha256) ||
    data.archive !== `t3-0.1.17-linux-x64-${data.sha256}.tar.gz`
  ) {
    throw new Error("Invalid T3 runtime manifest");
  }
  return {
    version: data.version,
    target: data.target,
    sha256: data.sha256,
    archive: path.resolve(path.dirname(manifest), data.archive),
  };
}
