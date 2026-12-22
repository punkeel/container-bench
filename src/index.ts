import { DurableObject, env } from "cloudflare:workers";
import dashboard from "./dashboard.html?raw";

const CONTAINER_PORT = 8080;
const READY_TIMEOUT_MS = 90_000;
const BENCH_TIMEOUT_MS = 120_000;
// Total budget for one full run (all sizes), guards against hung sizes.
const RUN_BUDGET_MS = 12 * 60 * 1000;
// A provider instance that booted less than a minute ago counts as a cold start.
const COLD_THRESHOLD_MS = 60_000;
// A hung external provider must never stall the whole benchmark run.
const EXT_FETCH_TIMEOUT_MS = 60_000;

// A single custom instance size, matched 1:1 with the Modal provider
// (1 vCPU / 2 GiB) so the cross-provider comparison is fair. Custom sizes
// require an account that supports them.
const CF_INSTANCE = { vcpu: 1, memoryMib: 2048, diskMb: 8192 };
const CF_SIZE_LABEL = "1vcpu-2gib";
const CF_LAZY_SIZE_LABEL = "1vcpu-2gib-lazy";
interface Size {
	readonly label: string;
	readonly instance: typeof CF_INSTANCE;
	readonly env?: Record<string, string>;
}
const SIZES: readonly Size[] = [
	{ label: CF_SIZE_LABEL, instance: CF_INSTANCE },
	{
		label: CF_LAZY_SIZE_LABEL,
		instance: CF_INSTANCE,
		env: { CLOUDFLARE_EXPERIMENTAL_DISK_PROVIDER_PATH: "disk-provider" },
	},
];

export interface SizeResult {
	size: string;
	trigger: string;
	runAt: string;
	coldBootMs: number | null;
	warmBootMs: number | null;
	apiMs: number | null;
	warmReqMs: number | null;
	bench: ContainerBench | null;
	error?: string;
}

// Bench response produced by container/server.js and the external providers.
interface ContainerBench {
	startedAt: string;
	finishedAt: string;
	uptimeMs?: number;
	sys: {
		node: string;
		arch: string;
		vcpus: number;
		cpuModel: string;
		memTotalMiB: number | null;
		diskTotalMiB: number | null;
		diskFreeMiB: number | null;
		rootfsFstype?: string | null;
		hostname: string;
	};
	cpu: {
		sha256: { ms: number | null; mbs: number | null };
		sha256mt?: { ms: number | null; mbs: number | null };
		primes: { ms: number | null; primes: number | null };
	};
	mem: { copy: { ms: number | null; mbs: number | null } };
	io: {
		seqWrite: { ms: number | null; mbs: number | null };
		seqRead: { ms: number | null; mbs: number | null };
		randWrite: { ms: number | null; iops: number | null };
		randRead: { ms: number | null; iops: number | null };
	};
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Analytics Engine has no null for doubles; we use -1 as "missing".
const num = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) ? v : -1;

// ---------------------------------------------------------------------------
// Durable Object: manages the Cloudflare container lifecycle and runs the
// benchmark for every instance size, measuring cold boot, warm boot and the
// suite. Uses the `durable_object` scheduling policy: the DO picks size.
// ---------------------------------------------------------------------------
export class BenchDO extends DurableObject {
	private current: Promise<SizeResult[]> | undefined;
	private bootGen = 0;
	private containerExit: string | null = null;

	run(trigger: string): Promise<SizeResult[]> {
		// Single-flight: overlapping triggers join the in-flight run.
		this.current ??= this.runOnce(trigger).finally(() => {
			this.current = undefined;
		});
		return this.current;
	}

	private async runOnce(trigger: string): Promise<SizeResult[]> {
		const runAt = new Date().toISOString();
		const t0 = Date.now();
		const results: SizeResult[] = [];

		for (const size of SIZES) {
			if (Date.now() - t0 > RUN_BUDGET_MS) {
				results.push(this.failed(size.label, trigger, runAt, "skipped: run budget exceeded"));
				continue;
			}
			const r = await this.runSize(size, trigger, runAt);
			if (!r.error) this.record(r);
			else console.error(`bench ${size.label} failed: ${r.error}`);
			results.push(r);
		}
		return results;
	}

	// Boot the container and wait until it answers HTTP. Measures the
	// end-to-end boot: start() call -> first successful request.
	private async bootAndReady(
		size: Size,
	): Promise<
		| { ok: true; apiMs: number; bootMs: number }
		| { ok: false; error: string }
	> {
		const container = this.ctx.container!;
		if (container.running) {
			await container.destroy("bench: force cold start");
		}
		this.containerExit = null;
		const gen = ++this.bootGen;
		const t0 = Date.now();
		try {
			container.start({
				image: container.images.base,
				instance: size.instance,
				enableInternet: false,
				...(size.env ? { env: size.env } : {}),
			});
		} catch (e) {
			return { ok: false, error: `start() failed: ${String(e)}` };
		}
		const apiMs = Date.now() - t0;
		container
			.monitor()
			.then(() => {
				if (gen === this.bootGen) this.containerExit = "container exited";
			})
			.catch((e: unknown) => {
				if (gen === this.bootGen) this.containerExit = String(e);
			});

		const port = container.getTcpPort(CONTAINER_PORT);
		const deadline = Date.now() + READY_TIMEOUT_MS;
		while (Date.now() < deadline) {
			if (this.containerExit) return { ok: false, error: this.containerExit };
			try {
				const res = await port.fetch("http://bench/health");
				if (res.ok) return { ok: true, apiMs, bootMs: Date.now() - t0 };
			} catch {
				// container still starting
			}
			await sleep(250);
		}
		return { ok: false, error: "container did not become ready in time" };
	}

	private async runSize(
		size: Size,
		trigger: string,
		runAt: string,
	): Promise<SizeResult> {
		const container = this.ctx.container!;

		// ---- Cold boot: instance was stopped, start from scratch ----
		const cold = await this.bootAndReady(size);
		if (!cold.ok) {
			return this.failed(size.label, trigger, runAt, cold.error);
		}
		const port = container.getTcpPort(CONTAINER_PORT);

		// Warm request latency: container hot, DO routing only.
		const tw = Date.now();
		await port.fetch("http://bench/health");
		const warmReqMs = Date.now() - tw;

		// ---- Benchmark suite ----
		let bench: ContainerBench | null = null;
		const benchDeadline = Date.now() + BENCH_TIMEOUT_MS;
		while (Date.now() < benchDeadline) {
			if (this.containerExit) break;
			try {
				const res = await port.fetch("http://bench/bench");
				if (res.ok) {
					bench = (await res.json()) as ContainerBench;
					break;
				}
			} catch {
				// bench takes a while; retry on transient errors
			}
			await sleep(1000);
		}
		if (!bench) {
			await container.destroy("bench: bench failed").catch(() => {});
			return this.failed(
				size.label,
				trigger,
				runAt,
				this.containerExit ?? "benchmark did not complete in time",
			);
		}

		// ---- Warm boot: immediate destroy + restart (image/host cache hot) ----
		let warmBootMs: number | null = null;
		const warm = await this.bootAndReady(size);
		if (warm.ok) {
			warmBootMs = warm.bootMs;
		} else {
			console.error(`bench ${size.label} warm boot failed: ${warm.error}`);
		}

		// Tear down so the next hourly run measures cold starts again.
		await container.destroy("bench: done").catch(() => {});

		return {
			size: size.label,
			trigger,
			runAt,
			coldBootMs: cold.bootMs,
			warmBootMs,
			apiMs: cold.apiMs,
			warmReqMs,
			bench,
		};
	}

	private failed(
		size: string,
		trigger: string,
		runAt: string,
		error: string,
	): SizeResult {
		return {
			size,
			trigger,
			runAt,
			coldBootMs: null,
			warmBootMs: null,
			apiMs: null,
			warmReqMs: null,
			bench: null,
			error,
		};
	}

	// Persist one run to Workers Analytics Engine.
	// blobs: [size, trigger, cpu_model, node_version, provider]
	// doubles: see SERIES_SELECT below for the column mapping.
	private record(r: SizeResult) {
		if (!r.bench) return;
		writePoint({
			label: r.size,
			provider: "cloudflare",
			trigger: r.trigger,
			coldBootMs: r.coldBootMs,
			apiMs: r.apiMs,
			warmReqMs: r.warmReqMs,
			warmBootMs: r.warmBootMs,
			e2eMs: null,
			internalBootMs: r.coldBootMs,
			bench: r.bench,
		});
	}
}

// ---------------------------------------------------------------------------
// Analytics Engine write + query
// ---------------------------------------------------------------------------
interface Point {
	label: string; // blob1: CF instance size, or provider name for externals
	provider: string; // blob5: "cloudflare" | "modal" | "modal-vm"
	trigger: string;
	coldBootMs: number | null;
	apiMs: number | null;
	warmReqMs: number | null;
	warmBootMs: number | null;
	e2eMs: number | null;
	internalBootMs: number | null;
	bench: ContainerBench;
}

function writePoint(p: Point) {
	const b = p.bench;
	env.METRICS.writeDataPoint({
		indexes: ["bench"],
		blobs: [
			p.label,
			p.trigger,
			b.sys.cpuModel,
			b.sys.node,
			p.provider,
		],
		doubles: [
			num(p.coldBootMs), // double1  cold_boot_ms
			num(p.apiMs), // double2  api_ms
			num(p.warmReqMs), // double3  warm_req_ms
			num(b.cpu.sha256?.mbs), // double4  cpu_sha_mbs
			num(b.cpu.primes?.ms), // double5  cpu_prime_ms
			num(b.mem.copy?.mbs), // double6  mem_copy_mbs
			num(b.io.seqWrite?.mbs), // double7  io_seq_write_mbs
			num(b.io.seqRead?.mbs), // double8  io_seq_read_mbs
			num(b.io.randWrite?.iops), // double9  io_rand_write_iops
			num(b.io.randRead?.iops), // double10 io_rand_read_iops
			num(b.sys.memTotalMiB), // double11 mem_total_mib
			num(b.sys.vcpus), // double12 vcpus
			num(b.sys.diskTotalMiB), // double13 disk_total_mib
			num(p.warmBootMs), // double14 warm_boot_ms
			num(p.e2eMs), // double15 e2e_ms
			num(p.internalBootMs), // double16 internal_boot_ms
			num(b.cpu.sha256mt?.mbs), // double17 cpu_sha256mt_mbs
		],
	});
}

const SERIES_SELECT = `
	SELECT
		timestamp,
		blob1 AS label,
		blob2 AS \`trigger\`,
		blob3 AS cpu_model,
		blob4 AS node_version,
		blob5 AS provider,
		double1 AS cold_boot_ms,
		double2 AS api_ms,
		double3 AS warm_req_ms,
		double4 AS cpu_sha_mbs,
		double5 AS cpu_prime_ms,
		double6 AS mem_copy_mbs,
		double7 AS io_seq_write_mbs,
		double8 AS io_seq_read_mbs,
		double9 AS io_rand_write_iops,
		double10 AS io_rand_read_iops,
		double11 AS mem_total_mib,
		double12 AS vcpus,
		double13 AS disk_total_mib,
		double14 AS warm_boot_ms,
		double15 AS e2e_ms,
		double16 AS internal_boot_ms,
		double17 AS cpu_sha256mt_mbs
	FROM events.analyticsEngine."container_bench"`;

async function querySeries(hours: number) {
	const h = Math.min(Math.max(Math.round(hours) || 24, 1), 24 * 90);
	const res = await env.ANALYTICS_SQL.query({
		// Only keep the matched-size comparison: the current CF size and
		// external providers. Legacy CF stock-size rows are excluded.
		query: `${SERIES_SELECT} WHERE timestamp > NOW() - INTERVAL '${h}' HOUR AND (blob1 IN ('${CF_SIZE_LABEL}', '${CF_LAZY_SIZE_LABEL}') OR blob5 IN ('modal', 'modal-vm')) ORDER BY timestamp ASC`,
	});
	return res.data;
}

async function queryLatest() {
	const res = await env.ANALYTICS_SQL.query({
		// The Analytics SQL binding requires a time range on every query.
		query: `${SERIES_SELECT} WHERE timestamp > NOW() - INTERVAL '2160' HOUR AND (blob1 IN ('${CF_SIZE_LABEL}', '${CF_LAZY_SIZE_LABEL}') OR blob5 IN ('modal', 'modal-vm')) ORDER BY timestamp DESC LIMIT 1`,
	});
	return res.data[0] ?? null;
}

// ---------------------------------------------------------------------------
// External provider (Modal): the hourly cron calls its /health and
// /bench endpoints, measures end-to-end latency, and records their metrics
// in the same dataset. Providers report process uptime so we can tell cold
// from warm.
// ---------------------------------------------------------------------------
async function runExternal(provider: string, rawUrl: string): Promise<void> {
	const base = rawUrl.replace(/\/+$/, "");
	if (!base) return;
	const fetchHealth = async () => {
		const t = Date.now();
		const res = await fetch(`${base}/health`, {
			headers: { "cache-control": "no-store" },
			cf: { cacheTtl: 0 },
			signal: AbortSignal.timeout(EXT_FETCH_TIMEOUT_MS),
		});
		const body = (await res.json()) as { uptimeMs?: number };
		return {
			e2eMs: Date.now() - t,
			uptimeMs: num(body.uptimeMs),
			bootMs: num((body as { bootMs?: number }).bootMs),
		};
	};

	// Cold -> warm sequence, mirroring the Cloudflare side:
	// 1. first request after idle — if the instance boots to serve it, this is
	//    the cold start, measured end-to-end from the Cloudflare edge
	// 2. immediate second request — warm request to the now-hot container
	// 3. bench suite
	const first = await fetchHealth();
	const cold = first.uptimeMs >= 0 && first.uptimeMs < COLD_THRESHOLD_MS;
	// The modal-vm entry reports the VM's internal boot on the cold request.
	const internalBootMs =
		cold && first.bootMs != null && first.bootMs >= 0 ? first.bootMs : null;
	const warm = await fetchHealth();

	const bres = await fetch(`${base}/bench`, {
		headers: { "cache-control": "no-store" },
		cf: { cacheTtl: 0 },
		signal: AbortSignal.timeout(BENCH_TIMEOUT_MS),
	});
	const bench = (await bres.json()) as ContainerBench;

	writePoint({
		label: provider,
		provider,
		trigger: "cron",
		// External providers only expose process uptime, so the honest cold-boot
		// number is the end-to-end /health latency (includes network RTT).
		coldBootMs: cold ? first.e2eMs : null,
		apiMs: null,
		warmReqMs: warm.e2eMs, // e2e of the immediately-following request
		warmBootMs: null, // no external equivalent: containers scale to zero
		e2eMs: first.e2eMs,
		internalBootMs, // modal-vm only (null => -1)
		bench,
	});
	console.log(
		`${provider} bench: ${cold ? "cold" : "warm"} cold_e2e=${first.e2eMs}ms warm_req=${warm.e2eMs}ms sha=${bench.cpu?.sha256?.mbs}MB/s`,
	);
}

function secretUrl(name: string): string {
	try {
		const v = (env as unknown as Record<string, unknown>)[name];
		return typeof v === "string" ? v.trim() : "";
	} catch {
		return "";
	}
}

// ---------------------------------------------------------------------------
// Worker entrypoint
// ---------------------------------------------------------------------------
export default {
	async fetch(request: Request, _env: unknown, ctx: ExecutionContext) {
		const url = new URL(request.url);

		if (url.pathname === "/" || url.pathname === "/index.html") {
			return new Response(dashboard, {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}

		if (url.pathname === "/api/series") {
			const hours = Number(url.searchParams.get("hours") ?? 24);
			const data = await querySeries(hours);
			return Response.json({ hours, rows: data });
		}

		if (url.pathname === "/api/latest") {
			return Response.json({ latest: await queryLatest() });
		}

		if (url.pathname === "/run" || url.pathname === "/api/run") {
			// Manual run: all sizes, two boots + suite each (~1-2 min total).
			const results = await ctx.exports.BenchDO.getByName("bench").run(
				"manual",
			);
			return Response.json({ results });
		}

		if (url.pathname === "/run-external" || url.pathname === "/api/run-external") {
			// Manually trigger the external-provider benchmarks (same as the
		// hourly cron does) — useful to verify a newly wired provider.
			const provider = url.searchParams.get("provider");
		const targets = (
				[
					["modal", secretUrl("MODAL_BENCH_URL")],
					["modal-vm", secretUrl("MODAL_VM_BENCH_URL")],
				] as const
			).filter(([name, url]) => url && (!provider || name === provider));
			if (!targets.length) {
				return Response.json(
					{ error: provider ? `${provider} is not configured` : "no external providers configured" },
				{ status: 404 },
				);
			}
			for (const [name, url] of targets) {
				await runExternal(name, url);
			}
			return Response.json({ ok: true, ran: targets.map(([n]) => n) });
		}

		return new Response("Not found", { status: 404 });
	},

	async scheduled(
		_controller: ScheduledController,
		_env: unknown,
		ctx: ExecutionContext,
	) {
		// External providers run in parallel with the Cloudflare sweep.
		for (const [provider, secret] of [
			["modal", secretUrl("MODAL_BENCH_URL")],
			["modal-vm", secretUrl("MODAL_VM_BENCH_URL")],
		] as const) {
			if (secret) {
				ctx.waitUntil(
					runExternal(provider, secret).catch((e) =>
						console.error(`${provider} bench failed: ${String(e)}`),
					),
				);
			}
		}

		const results = await ctx.exports.BenchDO.getByName("bench").run("cron");
		const summary = results
			.map((r) =>
				r.error
					? `${r.size}: ERR`
					: `${r.size}: cold=${r.coldBootMs}ms warm=${r.warmBootMs}ms`,
			)
			.join(" | ");
		console.log(`bench run done — ${summary}`);
	},
};
