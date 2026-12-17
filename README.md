# container-bench

Benchmarks Cloudflare Containers (and optionally Modal + Vercel) every hour,
stores results in Workers Analytics Engine, and shows them on a dashboard:

**https://container-bench.punkeel.workers.dev**

## What it measures

Per Cloudflare instance size (`lite` … `standard-4`, via the
`durable_object` scheduling policy so the Durable Object picks the size):

- **Cold boot** — `container.destroy()` → `start()` → first HTTP 200 (end to
  end, including the Durable Object hop)
- **Warm boot** — immediate destroy + restart (image/host caches hot)
- **Warm request** — latency of one request to the hot container
- **CPU** — sha256 throughput (4 MiB × 10), prime count < 60k
- **Memory** — memcpy bandwidth (32 MiB × 40)
- **Disk** — sequential write 128 MiB with fsync, sequential read, random 4K
  write/read IOPS

## Layout

- `cloudflare.config.ts` — Worker + Container + hourly cron (`0 * * * *`)
- `container/server.js` + `Dockerfile` — Node 26 bench server (Debian trixie)
- `src/index.ts` — `BenchDO` (container lifecycle + measurements), API,
  external provider pulls, Analytics Engine writes
- `src/dashboard.html` — the dashboard (served by the Worker)
- `providers/modal` — Modal app running the same container/server.js
- `providers/vercel` — Vercel function running the same benchmarks

## Deploy / run

```sh
npx cf deploy                                  # deploy everything
curl -X POST https://…/run                     # manual run, all 6 sizes
```

## Optional: other providers (both free)

### Modal — real container, $30/month free credits (uses cents)

Modal builds the exact same `container/Dockerfile` as Cloudflare (it adds its
mandatory Python runtime layer on top). The cron runs a cold→warm sequence on
both platforms: cold request (first after idle), warm request (immediate
second request), then the bench suite.

```sh
docker build -t modal-cli -f providers/modal/cli.Dockerfile .
docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" \
       -v "$PWD:/work" -w /work modal-cli token new
docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" \
       -v "$PWD:/work" -w /work modal-cli deploy providers/modal/modal_app.py
# note the URL, e.g. https://<ws>--container-bench-serve.modal.run
```

### Vercel — serverless function (not a container), Hobby plan $0

```sh
npm i -g vercel && vercel login
cd providers/vercel && vercel deploy --prod
# note the URL, e.g. https://container-bench.vercel.app
```

### Wire them up

Put both URLs in `cloudflare.config.ts` (`MODAL_BENCH_URL` /
`VERCEL_BENCH_URL`) and redeploy:

```sh
npx cf deploy
```

The hourly cron then calls each provider's `/health` (measuring cold-start
latency from the Cloudflare edge — a cold instance reports its own
`uptimeMs`) and `/bench`, and stores everything in the same dataset. External
rows appear as dashed lines on the charts and rows in the comparison table.

Caveats: Vercel functions run in one region (us-east-1 on Hobby), so e2e
latency includes network distance from Cloudflare's edge; and Vercel's
ephemeral `/tmp` may be too small for the disk benchmarks, in which case
those columns show "—".
