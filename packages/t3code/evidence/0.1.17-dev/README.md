# T3 Code 0.1.17 web development comparison

The [386 original web scenarios](comparison.csv) ran once per client with retries disabled. All 338 scenarios that passed on Foreman passed on stock T3. Both clients failed the same 40 scenarios and timed out on the same five. A shared failure can come from the scenario, environment or application. It does not establish an upstream bug.

| First run | Passed | Failed | Timed out |
| --- | ---: | ---: | ---: |
| Stock T3 | 341 | 40 | 5 |
| Foreman | 338 | 43 | 5 |

## Investigating differences

The release criterion for this comparison is zero reproducible SDK-specific behavioral regressions. Investigate every difference on fresh servers. Keep the original result even if the rerun passes. For intentional branding changes, verify the product label and the behavior behind it separately.

| Scenario | First run, Foreman / stock | [Fresh rerun](https://depot.dev/orgs/4z8l73c27s/workflows/kv0c0tt3kt), Foreman / stock |
| --- | --- | --- |
| `caret-onto-trigger-leaves-keys-with-text` | Failed / passed | Passed / failed |
| `finished-disconnect-keeps-current-thread` | Failed / passed | Passed / passed |
| `history-reveals-thread-after-unsent-draft` | Failed / passed | Failed / passed |

The caret result switched sides. A repository error notification intercepted the disconnect click. Neither failure reproduced on Foreman in the rerun. The history test looks for “T3 Code home”. Every Foreman group first verified “Foreman home” and “Boards” in a separate smoke test. The [release-binary evidence](https://github.com/Plana-Solutions/alchemy/blob/dc487ca439d077f6043b3573286e0bdc16c44d3b/evidence/compatibility.csv) records the history behavior with the adapted label. The strict development test still fails.

## Scope

The jobs checked out [SDK 54176e7](https://github.com/Plana-Solutions/alchemy/tree/54176e70b6bb031fc0ce89f5c10a1a011b7a0f61) and [T3 7d83e0c](https://github.com/pingdotgg/t3code/tree/7d83e0cad934e53da313b1e4e410695d9706669d). Each client used eight matching groups. Each group shared one T3 TypeScript server, Vite server and replay agent. Tests in a group can affect one another.

Foreman applied the SDK client patches, ran its branding transform on source before Vite served it, and loaded the product UI from Vite's project root. Both clients used upstream's unchanged server and scenario fixtures. This comparison excludes the production gateway, Foreman server program, desktop and paid providers. The CSV's release column comes from the separate 343/386 Foreman binary run.

## Verify and reproduce

From this directory, run `python3 verify.py` with Python 3.9 or newer. It checks the [archive](dev-evidence.zip) digest, internal checksums, selections and outcomes against the CSV. The two rerun columns are blank for scenarios that agreed on the first run.

The archive preserves the inline Depot workflows, including the test harness, and all 18 result archives. Extract it outside the checkout. Review the workflows before dispatching them to dedicated disposable Linux runners. They install Chromium dependencies and configure its sandbox with sudo.

```sh
sha256sum -c SHA256SUMS
work=$(mktemp -d)
unzip -q dev-evidence.zip -d "$work"
(cd "$work" && sha256sum -c SHA256SUMS)
cd "$(git rev-parse --show-toplevel)"
depot ci run --workflow "$work/official.yml" --repo Plana-Solutions/alchemy
```

Repeat the last command with the other filenames below. Dispatch one workflow at a time to stay within eight concurrent jobs. Each workflow checks out the pinned SDK commit. The rerun targets the three historical differences. New differences require separate investigation.

| Workflow | Original run |
| --- | --- |
| `official.yml` | [Stock groups 1–8](https://depot.dev/orgs/4z8l73c27s/workflows/9nl8ss2nxp) |
| `12.yml` | [Foreman groups 1–2](https://depot.dev/orgs/4z8l73c27s/workflows/g54h7kxkvm) |
| `34.yml` | [Foreman groups 3–4](https://depot.dev/orgs/4z8l73c27s/workflows/f6vpzbms2d) |
| `56.yml` | [Foreman groups 5–6](https://depot.dev/orgs/4z8l73c27s/workflows/7tk76rjz6d) |
| `78.yml` | [Foreman groups 7–8](https://depot.dev/orgs/4z8l73c27s/workflows/0q588r10j6) |
| `retry.yml` | [Both clients on fresh servers](https://depot.dev/orgs/4z8l73c27s/workflows/kv0c0tt3kt) |

Jobs exit unsuccessfully when any scenario fails. Download each job's artifact and match every file in `selection.json` to exactly one status in `results.json`. Check for 386 distinct executed scenarios per client before comparing by filename. Missing reports or skipped cases leave the comparison incomplete.
