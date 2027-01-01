/** A T3 Code release this package has patches and a built client for. */
export interface Release {
  /** The commit its `v<version>` tag points at. The patched client is built from it. */
  readonly commit: string;
  /** SHA-256 of each `t3-<version>-<target>` archive on the GitHub Release. */
  readonly archives: Readonly<Record<Target, string>>;
}

export type Target = "darwin-arm64" | "linux-arm64" | "linux-x64" | "win32-arm64" | "win32-x64";

export const releases = {
  "0.1.16": {
    commit: "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
    archives: {
      "darwin-arm64": "a9cb55a39c98e7d135e966edccc222a08c7ddba23c950e6730a3e045efd714b1",
      "linux-arm64": "44663d582c950774ef9fb1507349d96102dd3e71f5b728a88e20acf67b447c04",
      "linux-x64": "f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca",
      "win32-arm64": "456644baa26490095d0df3c2b9df64c1f9ec435428a7e342f1d9c16ca39f57c6",
      "win32-x64": "44af39d648fccec3ae5a5c9163d527432052812bd8025c774202f0db70012219",
    },
  },
  "0.1.17": {
    commit: "7d83e0cad934e53da313b1e4e410695d9706669d",
    archives: {
      "darwin-arm64": "602fd5e77515e30f04c9f1b08b7e2ea6f4a1cd8a32b4f375d0d669dd030f8cec",
      "linux-arm64": "16e3f22dcad0a3263d8c8908961ab085a7ccdfcbc69abd9400f262a7def0f931",
      "linux-x64": "bf4f5fb427ccc44d980f67884252febc8f34f5902ac07734c1cac2b2b33f332e",
      "win32-arm64": "284cbef4643438045bfa778d6654d18f394cd0b2707201167fe24d49a6b36e5f",
      "win32-x64": "9ac0650518e96406ea44c5d81dc5ab4e6baf31637a054fdf0e7ddf00bb18295a",
    },
  },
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

/** The release and platform supported for source-built custom runtimes. */
export const RUNTIME_VERSION = "0.1.18" as const satisfies Version;
export const RUNTIME_TARGET = "linux-x64" as const satisfies Target;

export const versions = Object.keys(releases) as ReadonlyArray<Version>;

export const isVersion = (version: string): version is Version => Object.hasOwn(releases, version);

export const archiveUrl = (version: Version, target: Target): string =>
  `https://github.com/pingdotgg/t3code/releases/download/v${version}/t3-${version}-${target}.${target.startsWith("win32") ? "zip" : "tar.gz"}`;
