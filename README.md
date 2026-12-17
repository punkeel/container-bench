# container-bench

Benchmarks Cloudflare Containers vs Modal every hour — **same custom image,
same instance size (1 vCPU / 2 GiB)** — and shows the results on a dashboard:

**https://container-bench.punkeel.workers.dev**

## What it measures

Each hourly run, per platform:

- **Cold boot** — first request after idle. Cloudflare: measured inside the
  Durable Object (`container.destroy()` → `start()` → first HTTP 200). Modal:
  measured end-to-end from the Cloudflare edge (includes network RTT).
- **Warm request** — latency of an immediately-following request to the hot
  container, measured the same way on both platforms.
- **Warm boot** — Cloudflare only: immediate destroy + restart (image/host
  caches hot). Modal has no external equivalent ("—" in the table).
- **CPU** — sha256 throughput (4 MiB × 10), prime count < 60k
- **Memory** — memcpy bandwidth (32 MiB × 40)
- **Disk** — sequential write 128 MiB with fsync, sequential read, random 4K
  write/read IOPS

Both platforms run the exact same Dockerfile (`container/Dockerfile`,
node:26-trixie-slim + `server.js`); Modal adds its mandatory Python runtime
layer on top. All results go into one Workers Analytics Engine dataset; the
dashboard queries it back through the Analytics SQL binding (no tokens).

## Layout

- `cloudflare.config.ts` — Worker + Container + hourly cron (`0 * * * *`)
- `container/` — the shared image (Dockerfile + Node 26 bench server)
- `src/index.ts` — `BenchDO` (container lifecycle + measurements), API,
  external provider pull, Analytics Engine writes
- `src/dashboard.html` — the dashboard (served by the Worker)
- `providers/modal` — Modal app running the same Dockerfile

The Cloudflare side uses the `durable_object` scheduling policy and boots a
custom instance size (`{ vcpu: 1, memoryMib: 2048, diskMb: 8192 }`) matched to
the Modal function's `cpu=1.0, memory=2048`. Modal's sandbox exposes the
whole host VM through `/proc`, so the configured allocation is reported via
`BENCH_VCPUS`/`BENCH_MEM_MIB` env vars instead.

## Deploy

```sh
npx cf deploy     # Cloudflare Worker + Container + cron
curl -X POST https://…/run                    # manual Cloudflare run
curl "https://…/run-external?provider=modal" # manual Modal run
```

### Modal — real container, $30/month free credits (uses cents)

```sh
docker build -t modal-cli -f providers/modal/cli.Dockerfile .
docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" \
       -v "$PWD:/work" -w /work modal-cli token new
docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" \
       -v "$PWD:/work" -w /work modal-cli deploy providers/modal/modal_app.py
# note the URL, e.g. https://<ws>--container-bench-serve.modal.run
```

Put the URL in `cloudflare.config.ts` (`MODAL_BENCH_URL`) and redeploy. The
hourly cron then runs the cold→warm sequence against it alongside the
Cloudflare sweep.

## Caveats

- Modal's `scaledown_window=60` guarantees a cold start on the hourly cadence,
  but its enforcement is lazy — rapid back-to-back manual runs may hit a
  container that hasn't reaped yet.
- Modal's CPU limits are loosely enforced (the host's cores are visible and
  bursty), so its compute numbers partly reflect that.
- Modal cold-start measurements include network distance from the Cloudflare
  edge to us-east; at ~200ms it doesn't change the story.
