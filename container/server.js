// Tiny HTTP benchmark server running inside the Cloudflare Container.
// GET /health -> 200 once the server is listening (used to measure end-to-end boot time)
// GET /bench  -> runs the full benchmark suite, returns JSON

const http = require("http");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const PORT = 8080;
const MB = 1024 * 1024;

function msSince(t) {
	return Number(process.hrtime.bigint() - t) / 1e6;
}

function round(n, d = 2) {
	return Math.round(n * 10 ** d) / 10 ** d;
}

// Some providers (Modal) expose the whole host through /proc; cgroup v2
// limits reflect what the container actually gets.
function cgroupMemMiB() {
	try {
		const v = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
		if (v && v !== "max") return Math.round(parseInt(v, 10) / MB);
	} catch {}
	return null;
}

function cgroupCpus() {
	try {
		const [quota, period] = fs
			.readFileSync("/sys/fs/cgroup/cpu.max", "utf8")
			.trim()
			.split(/\s+/);
		if (quota !== "max" && period) {
			return Math.round((parseInt(quota, 10) / parseInt(period, 10)) * 100) / 100;
		}
	} catch {}
	return null;
}

function sysInfo() {
	const cpus = os.cpus();
	let memTotalMiB = null;
	let diskTotalMiB = null;
	let diskFreeMiB = null;
	try {
		const m = fs
			.readFileSync("/proc/meminfo", "utf8")
			.match(/^MemTotal:\s+(\d+) kB/m);
		if (m) memTotalMiB = Math.round(parseInt(m[1], 10) / 1024);
	} catch {}
	const cgMem = cgroupMemMiB();
	if (cgMem != null) {
		memTotalMiB = memTotalMiB == null ? cgMem : Math.min(memTotalMiB, cgMem);
	}
	let rootfsFstype = null;
	try {
		const st = fs.statfsSync("/tmp");
		diskTotalMiB = Math.round((st.blocks * st.bsize) / MB);
		diskFreeMiB = Math.round((st.bfree * st.bsize) / MB);
	} catch {}
	try {
		for (const line of fs.readFileSync("/proc/mounts", "utf8").split("\n")) {
			const parts = line.split(" ");
			if (parts[1] === "/" && parts[2] && parts[2] !== "rootfs") {
				rootfsFstype = parts[2];
			}
		}
	} catch {}
	return {
		node: process.version,
		arch: os.arch(),
		// Providers that expose the whole host (e.g. Modal) can pass the
		// configured allocation via env; the /proc numbers alone would lie.
		vcpus: process.env.BENCH_VCPUS
			? Number(process.env.BENCH_VCPUS)
			: cgroupCpus() ?? cpus.length,
		cpuModel: (cpus[0] && cpus[0].model) || "unknown",
		memTotalMiB: process.env.BENCH_MEM_MIB
			? Number(process.env.BENCH_MEM_MIB)
			: memTotalMiB,
		diskTotalMiB,
		diskFreeMiB,
		rootfsFstype,
		hostname: os.hostname(),
	};
}

// ---------- CPU ----------
function benchSha256() {
	// Fixed workload so runs stay comparable across time.
	const buf = crypto.randomBytes(4 * MB);
	const iterations = 10;
	const t = process.hrtime.bigint();
	for (let i = 0; i < iterations; i++) {
		const h = crypto.createHash("sha256").update(buf).digest();
		if (h.length !== 32) throw new Error("bad hash");
	}
	const ms = msSince(t);
	return {
		ms: round(ms, 1),
		mbs: round((iterations * 4) / (ms / 1000)),
	};
}

// Two threads hashing: measures whether the platform actually enforces the
// vCPU quota. On an enforced 1 vCPU, combined throughput ~= single-thread;
// on an over-committed host, ~= 2x.
function benchSha256MT() {
	const { Worker } = require("worker_threads");
	const code = `
		const { parentPort } = require("worker_threads");
		const crypto = require("crypto");
		const buf = crypto.randomBytes(4 * 1024 * 1024);
		const t = process.hrtime.bigint();
		for (let i = 0; i < 5; i++) crypto.createHash("sha256").update(buf).digest();
		parentPort.postMessage(Number(process.hrtime.bigint() - t) / 1e6);
	`;
	return new Promise((resolve, reject) => {
		let done = 0;
		let mbs = 0;
		const onMsg = (ms) => {
			mbs += (5 * 4) / (ms / 1000);
			if (++done === 2) resolve({ mbs: round(mbs) });
		};
		for (let i = 0; i < 2; i++) {
			const w = new Worker(code, { eval: true });
			w.on("message", onMsg);
			w.on("error", reject);
		}
	});
}

function benchPrimes() {
	// Trial-division sieve-free prime count: classic integer/branch bench.
	const limit = 60000;
	const t = process.hrtime.bigint();
	let count = 0;
	for (let n = 2; n < limit; n++) {
		let isPrime = true;
		for (let d = 2; d * d <= n; d++) {
			if (n % d === 0) {
				isPrime = false;
				break;
			}
		}
		if (isPrime) count++;
	}
	return { ms: round(msSince(t), 1), primes: count };
}

// ---------- Memory ----------
function benchMemCopy() {
	// memcpy bandwidth: copy 32 MiB buffer 40x (~1.25 GiB moved)
	const size = 32 * MB;
	const src = Buffer.alloc(size, 0xab);
	const dst = Buffer.alloc(size);
	const iterations = 40;
	// warmup
	dst.set(src);
	const t = process.hrtime.bigint();
	for (let i = 0; i < iterations; i++) dst.set(src);
	const ms = msSince(t);
	return {
		ms: round(ms, 1),
		mbs: round((iterations * size) / MB / (ms / 1000)),
	};
}

// ---------- IO ----------
function benchSeqWrite() {
	// Sequential 1 MiB writes of 128 MiB, fsync at the end (flush included).
	const path = "/tmp/bench-seq.bin";
	const chunk = Buffer.alloc(MB, 0xcd);
	const chunks = 128;
	const fd = fs.openSync(path, "w");
	const t = process.hrtime.bigint();
	for (let i = 0; i < chunks; i++) fs.writeSync(fd, chunk);
	fs.fsyncSync(fd);
	const ms = msSince(t);
	fs.closeSync(fd);
	fs.unlinkSync(path);
	return { ms: round(ms, 1), mbs: round(chunks / (ms / 1000)) };
}

function benchSeqRead(path, chunks) {
	const chunk = Buffer.alloc(MB);
	const fd = fs.openSync(path, "r");
	const t = process.hrtime.bigint();
	let sum = 0;
	for (let i = 0; i < chunks; i++) {
		const read = fs.readSync(fd, chunk, 0, MB, i * MB);
		sum += read;
	}
	const ms = msSince(t);
	fs.closeSync(fd);
	if (sum !== chunks * MB) throw new Error("short read");
	return { ms: round(ms, 1), mbs: round(chunks / (ms / 1000)) };
}

function benchRandomWrite(size, ops) {
	// Random-offset 4 KiB writes on a preallocated file -> buffered IOPS
	const path = "/tmp/bench-rand.bin";
	fs.writeFileSync(path, Buffer.alloc(size));
	const buf = crypto.randomBytes(4096);
	const fd = fs.openSync(path, "r+");
	const t = process.hrtime.bigint();
	for (let i = 0; i < ops; i++) {
		const off = Math.floor(Math.random() * (size / 4096 - 1)) * 4096;
		fs.writeSync(fd, buf, 0, 4096, off);
	}
	const ms = msSince(t);
	fs.closeSync(fd);
	fs.unlinkSync(path);
	return { ms: round(ms, 1), iops: Math.round(ops / (ms / 1000)) };
}

function benchRandomRead(size, ops) {
	const path = "/tmp/bench-rand-read.bin";
	fs.writeFileSync(path, crypto.randomBytes(Math.min(size, 64 * MB)));
	const buf = Buffer.alloc(4096);
	const fd = fs.openSync(path, "r");
	const t = process.hrtime.bigint();
	let sum = 0;
	for (let i = 0; i < ops; i++) {
		const off = Math.floor(Math.random() * (size / 4096 - 1)) * 4096;
		sum += fs.readSync(fd, buf, 0, 4096, off);
	}
	const ms = msSince(t);
	fs.closeSync(fd);
	fs.unlinkSync(path);
	if (sum !== ops * 4096) throw new Error("short read");
	return { ms: round(ms, 1), iops: Math.round(ops / (ms / 1000)) };
}

const uptimeMs = () => Math.round(process.uptime() * 1000);

async function runBenchmarks() {
	const result = {
		startedAt: new Date().toISOString(),
		sys: sysInfo(),
		cpu: {},
		mem: {},
		io: {},
		uptimeMs: uptimeMs(),
	};
	result.cpu.sha256 = benchSha256();
	result.cpu.sha256mt = await benchSha256MT();
	result.cpu.primes = benchPrimes();
	result.mem.copy = benchMemCopy();
	result.io.seqWrite = benchSeqWrite();

	// Seq read reads back a freshly written file (mostly warm page cache,
	// but consistent across runs).
	const readPath = "/tmp/bench-read.bin";
	fs.writeFileSync(readPath, Buffer.alloc(128 * MB, 0xef));
	result.io.seqRead = benchSeqRead(readPath, 128);
	fs.unlinkSync(readPath);

	result.io.randWrite = benchRandomWrite(64 * MB, 2500);
	result.io.randRead = benchRandomRead(64 * MB, 2500);
	result.finishedAt = new Date().toISOString();
	return result;
}

const server = http.createServer(async (req, res) => {
	if (req.method !== "GET") {
		res.writeHead(405).end();
		return;
	}
	if (req.url === "/health") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, uptimeMs: uptimeMs() }));
		return;
	}
	if (req.url === "/bench") {
		try {
			const data = await runBenchmarks();
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(data));
		} catch (err) {
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: String(err) }));
		}
		return;
	}
	res.writeHead(404).end();
});

// Bind explicitly to the external interface: required by Modal's web_server
// proxy (and fine on Cloudflare Containers).
server.listen(PORT, "0.0.0.0", () => {
	console.log(`bench server listening on 0.0.0.0:${PORT}`);
});
