/** A T3 Code release this package has patches and a built client for. */
export interface Release {
  /** The commit its `v<version>` tag points at. The patched client is built from it. */
  readonly commit: string;
  /** SHA-256 of each `t3-<version>-<target>` archive on the GitHub Release. */
  readonly archives: Readonly<Record<Target, string>>;
}

export type Target = "darwin-arm64" | "linux-arm64" | "linux-x64" | "win32-arm64" | "win32-x64";

export const releases = {
  "0.1.18": {
    commit: "54edf6af83e72fefa86c2977afdd762b9075101c",
    archives: {
      "darwin-arm64": "87f84d2fcce6ddc3bada3373bb32fac216892310a6b7e8891f6f2cbe4090f26d",
      "linux-arm64": "2ca70437fa3e5ab01db0c9f97a8d4a8e9cd5f774815522816536f1ba6ed09bb5",
      "linux-x64": "f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2",
      "win32-arm64": "693bcf25cdf7d3f2ca878502598c78e4ce07a031e600dcc65b7628e1868a39db",
      "win32-x64": "beb0551cc980ea54c04901d3f4266510efa307d27b03fd7f8048a7a41784d26e",
    },
  },
} satisfies Record<string, Release>;

/** A T3 Code release this version of the package supports. */
export type Version = keyof typeof releases;

export const versions = Object.keys(releases) as ReadonlyArray<Version>;

export const isVersion = (version: string): version is Version => Object.hasOwn(releases, version);

export const archiveUrl = (version: Version, target: Target): string =>
  `https://github.com/pingdotgg/t3code/releases/download/v${version}/t3-${version}-${target}.${target.startsWith("win32") ? "zip" : "tar.gz"}`;
