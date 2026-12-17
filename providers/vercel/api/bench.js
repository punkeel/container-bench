// Single function handling both endpoints so /health and /bench share one
// instance: /health warms it (and reveals cold start via uptimeMs), /bench
// then reuses the warm process. The Cloudflare Worker's hourly cron calls:
//   GET /health -> {"ok": true, "uptimeMs": ...}
//   GET /bench  -> full benchmark JSON
const { runBenchmarks } = require("./bench-core.js");

module.exports = async (req, res) => {
	const op = new URL(req.url, "http://localhost").searchParams.get("op");

	if (op === "health") {
		return res
			.status(200)
			.json({ ok: true, uptimeMs: Math.round(process.uptime() * 1000) });
	}
	if (op === "bench") {
		return res.status(200).json(runBenchmarks());
	}
	res.status(404).end();
};
