// Benchmark core for the Vercel provider. Mirrors container/server.js so
// numbers are comparable. Each section is fault-tolerant: on Vercel only
// /tmp is writable (ephemeral, limited size), so IO benches can fail there.

const fs = require("fs");
const os = require("os");
const crypto = require("crypto");

const MB = 1024 * 1024;

function msSince(t) {
	return Number(process.hrtime.bigint() - t) / 1e6;
}
function round(n, d = 2) {
	return Math.round(n * 10 ** d) / 10 ** d;
}
function safe(fn) {
	try {
		return fn();
	} catch {
		return null;
	}
}

function sysInfo() {
	const cpus = os.cpus();
	let memTotalMiB = null;
	let diskTotalMiB = null;
	let diskFreeMiB = null;
	memTotalMiB = safe(() => Math.round(os.totalmem() / MB)) ?? null;
	diskTotalMiB = safe(() => {
		const st = fs.statfsSync("/tmp");
		return Math.round((st.blocks * st.bsize) / MB);
	}) ?? null;
	diskFreeMiB = safe(() => {
		const st = fs.statfsSync("/tmp");
		return Math.round((st.bfree * st.bsize) / MB);
	}) ?? null;
	return {
		node: process.version,
		arch: os.arch(),
		vcpus: cpus.length,
		cpuModel: (cpus[0] && cpus[0].model) || "unknown",
		memTotalMiB,
		diskTotalMiB,
		diskFreeMiB,
		hostname: os.hostname(),
	};
}

// ---------- CPU ----------
function benchSha256() {
	return safe(() => {
		const buf = crypto.randomBytes(4 * MB);
		const iterations = 10;
		const t = process.hrtime.bigint();
		for (let i = 0; i < iterations; i++) {
			const h = crypto.createHash("sha256").update(buf).digest();
			if (h.length !== 32) throw new Error("bad hash");
		}
		const ms = msSince(t);
		return { ms: round(ms, 1), mbs: round((iterations * 4) / (ms / 1000)) };
	});
}

function benchPrimes() {
	return safe(() => {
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
	});
}

// ---------- Memory ----------
function benchMemCopy() {
	return safe(() => {
		const size = 32 * MB;
		const src = Buffer.alloc(size, 0xab);
		const dst = Buffer.alloc(size);
		const iterations = 40;
		dst.set(src);
		const t = process.hrtime.bigint();
		for (let i = 0; i < iterations; i++) dst.set(src);
		const ms = msSince(t);
		return { ms: round(ms, 1), mbs: round((iterations * size) / MB / (ms / 1000)) };
	});
}

// ---------- IO ----------
function benchSeqWrite() {
	return safe(() => {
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
	});
}

function benchSeqRead() {
	return safe(() => {
		const path = "/tmp/bench-read.bin";
		fs.writeFileSync(path, Buffer.alloc(128 * MB, 0xef));
		const chunk = Buffer.alloc(MB);
		const fd = fs.openSync(path, "r");
		const t = process.hrtime.bigint();
		let sum = 0;
		for (let i = 0; i < 128; i++) sum += fs.readSync(fd, chunk, 0, MB, i * MB);
		const ms = msSince(t);
		fs.closeSync(fd);
		fs.unlinkSync(path);
		if (sum !== 128 * MB) throw new Error("short read");
		return { ms: round(ms, 1), mbs: round(128 / (ms / 1000)) };
	});
}

function benchRandomWrite() {
	return safe(() => {
		const path = "/tmp/bench-rand.bin";
		const size = 64 * MB;
		fs.writeFileSync(path, Buffer.alloc(size));
		const buf = crypto.randomBytes(4096);
		const ops = 2500;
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
	});
}

function benchRandomRead() {
	return safe(() => {
		const path = "/tmp/bench-rand-read.bin";
		const size = 64 * MB;
		fs.writeFileSync(path, crypto.randomBytes(Math.min(size, 64 * MB)));
		const buf = Buffer.alloc(4096);
		const ops = 2500;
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
	});
}

function runBenchmarks() {
	return {
		startedAt: new Date().toISOString(),
		sys: sysInfo(),
		cpu: { sha256: benchSha256(), primes: benchPrimes() },
		mem: { copy: benchMemCopy() },
		io: {
			seqWrite: benchSeqWrite(),
			seqRead: benchSeqRead(),
			randWrite: benchRandomWrite(),
			randRead: benchRandomRead(),
		},
		finishedAt: new Date().toISOString(),
		uptimeMs: Math.round(process.uptime() * 1000),
	};
}

module.exports = { runBenchmarks };
