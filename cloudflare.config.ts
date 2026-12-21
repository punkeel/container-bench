import {
	bindings,
	defineConfig,
	defineContainer,
	exports,
	triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const benchContainer = defineContainer({
	name: "bench",
	schedulingPolicy: "durable-object",
	images: {
		base: {
			dockerfile: "./container/Dockerfile",
			buildContext: "./container",
		},
	},
	ssh: { enabled: false },
});

export default defineConfig({
	worker: {
		name: "container-bench",
		compatibilityDate: "2026-12-12",
		entrypoint,
		observability: { enabled: true },
		// Hourly benchmark run
		triggers: [triggers.scheduled({ schedule: "0 * * * *" })],
		exports: {
			BenchDO: exports.durableObject({
				storage: "sqlite",
				container: benchContainer,
			}),
		},
		env: {
			// Metrics written by the benchmark (dataset auto-created)
			METRICS: bindings.analyticsEngineDataset({ name: "container_bench" }),
			// Query metrics back for the dashboard, no API token needed
			ANALYTICS_SQL: bindings.analyticsSql(),
			// Optional external provider to benchmark hourly (empty = skip).
			MODAL_BENCH_URL: bindings.text(
				"https://punkeel--container-bench-serve.us-east.modal.run",
			),
			// Modal VM runtime (Sandbox with runtime="vm"), same image/size
			MODAL_VM_BENCH_URL: bindings.text(
				"https://punkeel--container-bench-vm-serve.us-east.modal.run",
			),
		},
	},
	containers: [benchContainer],
});
