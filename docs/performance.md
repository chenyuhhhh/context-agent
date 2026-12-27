# Offline performance and safety checks

The primary measure is completed **pairs of local tasks per second**. Both members use the public Pi SDK with a deterministic provider and real session persistence, Git, memory search, file authorization, write leases and bubblewrap. Each starts a new process, locates the runtime, reads code, recalls an earlier note, writes a file and verifies it in the sandbox. Any failed process or incorrect tool result invalidates the run.

## Results

Linux x86-64 on WSL2, Ryzen 7 5800H, 12 logical CPUs, 5.8 GiB RAM, Node 24.14.1, Pi 0.84.1 and bubblewrap 0.9.0. The reference is `a1788e456dfe1a7ab2283d79506a81934cae7fd6`. Each cell gives p50 and p95 in milliseconds unless otherwise marked. The first column is the frozen baseline. A second run of the same unmodified build measures host variation.

| Workload | Original | Original repeated | Refactored |
|---|---:|---:|---:|
| Net time per task pair | 4427.64 / 4453.26 | 3958.56 / 4034.57 | 3870.88 / 4041.79 |
| CPU per pair | 5045.60 / 5096.15 | 5008.35 / 5118.63 | 4870.59 / 5027.66 |
| A ready to disposal | 374.62 / 393.98 | 327.24 / 337.75 | 274.37 / 286.49 |
| B ready to disposal | 1048.06 / 1063.08 | 959.01 / 971.62 | 832.93 / 920.62 |
| A peak RSS (MiB) | 181.93 / 183.67 | 181.96 / 183.32 | 199.07 / 200.12 |
| B peak RSS (MiB) | 205.13 / 206.32 | 204.95 / 206.56 | 250.29 / 253.84 |
| Interactive peak RSS (MiB) | 177.55 / 179.56 | 177.99 / 179.51 | 123.55 / 124.68 |
| First frame | 1484.21 / 1835.18 | 1350.34 / 2205.50 | 518.30 / 538.83 |
| Agents response | 1602.62 / 1960.69 | 1467.54 / 2322.91 | 636.44 / 656.28 |
| Restored history | 1590.08 / 1670.17 | 1424.38 / 1465.58 | 628.89 / 696.32 |
| Restored agents response | 1617.08 / 1697.89 | 1450.43 / 1491.36 | 654.03 / 723.83 |
| Help | 1353.15 / 1443.48 | 1233.13 / 1333.03 | 40.29 / 43.60 |
| Built-in auth list | 1373.60 / 1614.18 | 1248.98 / 1320.57 | 103.64 / 111.84 |
| Repeated query, 1000 notes | 632.15 / 645.77 | 585.60 / 604.72 | 36.20 / 44.05 |
| One edit, 1000 notes | 657.54 / 671.83 | 608.00 / 618.99 | 42.04 / 50.49 |

The primary target of 100× would require at most 44.28 ms per pair. Importing Pi in one fresh process alone took 976.63 ms at the median in the last run. Two empty Node startups cost about 53.04 ms. The benchmark driver imports Pi to register the deterministic provider. Bundling the executable helps interactive startup while leaving that driver cost in place.

The interleaved check alternated builds to reduce the impact of host variation. Median time per pair fell from 3923.99 to 3821.42 ms (1.027× throughput). Of the 15 matched observations, 12 improved. Resampling matched indices 10,000 times gave a descriptive 95% interval of 1.003–1.048× for the ratio of medians. The separate runs against the frozen baseline gave 1.144×. In the interleaved group, output per CPU second rose by 3.83%.

The 90% latency reduction was reached for help and built-in provider discovery. Interactive startup, history restoration, the 3× runtime target and the 70% peak memory reduction remain open. Peak RSS increased for both replay workspaces, by 9.43% for A and 22.02% for B. In the interleaved comparison, pairs per unit of estimated memory budget fell by 12.64%. This budget sums each process's peak RSS multiplied by its wall time, including note creation. It is an upper estimate for the two task processes only. Do not extrapolate these offline measurements to live model latency, discovery quality, tokens or cost.

The separate one-note control went from 2.89 to 3.61 ms per repeated query. A fresh coordination transaction protects against publishing obsolete results after a forget operation. At 1000 notes the same control improved from 600.89 to 34.39 ms. The npm archive grew from 0.88 to 2.92 MiB. Isolated `npm install --omit=dev` trees, including the product, measured 207.39 and 219.20 MiB by apparent size.

### Terminal comparison

Both captures use 116×36 tmux panes in copies of the same synthetic project with no API credentials. Each image was rendered from a captured ANSI buffer, with the original runtime and tmux diagnostics preserved.

[![Model and delegation status before and after the change](performance/agents.png)](performance/agents.png)

## Reproduce

Use a clean Linux machine with Python 3.11+, a supported Node version, Git, bubblewrap, ripgrep and fd on PATH. The kernel must allow bubblewrap to create user, network and PID namespaces. Build both trees with the same Node and npm. The final measurements used rebuilt fixtures. Both working copies and the reference dependency tree matched recursively before the run. The entry count includes Vite cache directories. The original cache contents from the first measurement were not independently hashed. The baseline directory should be a clean export because both workspaces copy its `src`, `test` and README. This example installs from the lockfiles and leaves results in a new temporary directory.

```bash
set -eu
work=$(mktemp -d)
mkdir "$work/base"
git archive a1788e456dfe1a7ab2283d79506a81934cae7fd6 | tar -x -C "$work/base"
(cd "$work/base" && npm ci && npm run build)
npm ci
npm run build
PI_OFFLINE=1 python3 scripts/performance/measure.py "$work/base" "$PWD" "$work/results"
printf '%s\n' "$work/results"
```

The comparison script makes private homes and disposable Git repositories. Application processes receive only the search path, terminal settings, locale, isolated home and `PI_OFFLINE=1`. It never prompts a real provider. It retains the warm-up at index zero, then collects 15 measurements, rotating command order and alternating builds. A contains 151 tracked files. B adds the baseline dependency tree, originally 39,707 entries including its root. The first workspace alternates across pairs independently of build order. The process clock includes startup, three turns, six actual tools and disposal. Only the time to seed 100 synthetic notes is deducted. The two net times for each sample are summed **before** taking the median. Throughput is 1000 divided by the median in ms.

- `samples.jsonl` records wall and CPU time in ms and peak RSS in KiB. CPU comes from Linux `wait4` and includes reaped children and seeding. Replay peak RSS comes from Node's own resource usage. It does not measure simultaneous RSS across a process tree.
- `stats.json` contains medians and nearest-rank p95, which is the maximum for 15 samples. Its memory fields retain KiB. The historical phase-one `stats.json` files divided those fields by 1024 despite the `KiB` suffix. The table uses MiB throughout.
- Startup uses an actual 116×36 PTY and an offline OpenAI model selection. Frame means the context-capacity indicator appeared. Ready means the response to `/agents` showed its delegation budget. Resume additionally waits for verified history. Do not introduce any of these markers into an earlier screen.
- The two `*-micro.jsonl` files report workspace scans, two-snapshot change measurement and FTS queries over 1, 100 and 1000 notes. Discard sample zero for repeated operations. Initial index creation has one sample per size and is descriptive only.

## Design and operational limits

The CLI uses esbuild splitting and keeps native provider imports, Pi assets, the image worker, WASM and the cleanup registry at their installed locations. The library entry is compiled as Node ESM. Review `scripts/build-cli.mjs` when upgrading Pi and verify a packed installation with the minimum supported Node version. The build checks versions before sharing module instances and emits third-party notices.

Memory search hashes the exact Markdown slices, publishes changed chunks in a SQLite transaction and checks the workspace epoch and index identity. Small file reads yield between short batches. Interactive searches over a sessions directory with at least 2000 entries use a short-lived worker. Cancellation discards results after safe completion and can take as long as an in-progress query. SQLite busy timeouts are 5 s for the index and 30 s for coordination. Searches still read all current inputs. Worktree snapshots use bounded metadata with device, inode, change time and mode. Equal metadata on coarse filesystems can still conceal a change.

The authority files, sessions, credentials, rule format and per-project trust directory are unchanged. Only the rebuildable search database adds tables. To refresh it, stop all writers and move `memory-search.sqlite` and its WAL and SHM sidecars together into private storage. The next search rebuilds from current Markdown. Leave the coordination database, consumption records and journals intact. If reverting the installed version, rebuild again from the latest authoritative files and respect every deletion, revocation and credential rotation. Never restore an old search database after a forget operation.

For correctness checks use `npm run verify`, `node scripts/sandbox-smoke.mjs` and `node scripts/memory-eval.mjs` after a build. The CLI integration tests use a loopback-only streaming server and synthetic credentials. Keep production credentials out of test environments.
