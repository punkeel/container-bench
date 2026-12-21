"""
Cloudflare Containers Benchmark — Modal VM provider.

Modal Sandboxes run in two runtimes: the default gVisor sandbox (what
modal_app.py uses) and hardware-virtualized microVMs (`runtime="vm"` — own
Linux kernel, KVM). This app benchmarks the VM runtime with the exact same
container/Dockerfile image, so the dashboard can compare Cloudflare vs
Modal (gVisor) vs Modal (VM).

Architecture: a small gVisor-fronted HTTP entry function (stable public URL)
boots a VM Sandbox on demand and proxies the same cold->warm sequence the
Cloudflare Worker runs everywhere:

  GET /health -> boots a fresh VM if none is alive (cold), then returns the
                 bench server's {ok, uptimeMs} — a cold VM reports a small
                 uptimeMs, so the Worker marks the run cold and records the
                 end-to-end latency. An immediate second call is the warm
                 request.
  GET /bench  -> fetches the suite from the VM's bench server, then
                 terminates the VM so the next hourly run is cold again.

The entry function's own gVisor cold start is part of the end-to-end path —
that is what a client requesting a Modal VM experiences.
"""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import modal

app = modal.App("container-bench-vm")

CONTAINER_DIR = Path(__file__).resolve().parent.parent.parent / "container"

# Same image definition as Cloudflare and the gVisor Modal app.
image = modal.Image.from_dockerfile(
    CONTAINER_DIR / "Dockerfile",
    context_dir=CONTAINER_DIR,
    add_python="3.12",
)

CPU = 1.0
MEMORY_MIB = 2048

VM_TIMEOUT_S = 300  # hard cap on a sandbox's lifetime
VM_IDLE_TIMEOUT_S = 60  # reap if the sequence dies mid-way

state = {"sb": None}
lock = threading.Lock()

# Readiness probe + first health response in one exec: retry /health from
# inside the VM until the bench server answers, then print its JSON.
READINESS_JS = """
const t0 = Date.now();
(async () => {
  while (Date.now() - t0 < 90_000) {
    try {
      const r = await fetch("http://localhost:8080/health");
      if (r.ok) { console.log(await r.text()); process.exit(0); }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  process.exit(1);
})();
"""

FETCH_JS = """
(async () => {
  const r = await fetch("http://localhost:8080%s");
  if (!r.ok) process.exit(1);
  console.log(await r.text());
})();
"""


def node_fetch(sb: modal.Sandbox, path: str, timeout_s: int) -> dict:
    proc = sb.exec(
        "node",
        "-e",
        FETCH_JS % path,
        timeout=timeout_s,
        workdir="/app",
    )
    proc.wait()
    out = proc.stdout.read()
    if proc.returncode != 0:
        raise RuntimeError(f"fetch {path} in VM failed (rc={proc.returncode})")
    return json.loads(out)


def ensure_vm() -> tuple[modal.Sandbox, float | None]:
    """Return (live VM sandbox, boot seconds if this call cold-booted it)."""
    with lock:
        sb = state["sb"]
        if sb is not None and sb.poll() is None:
            return sb, None
        boot_t0 = time.time()

        # Cold: boot a fresh hardware-virtualized VM with the shared image.
        sb = modal.Sandbox.create(
            app=app,
            image=image,
            runtime="vm",
            cpu=CPU,
            memory=MEMORY_MIB,
            timeout=VM_TIMEOUT_S,
            idle_timeout=VM_IDLE_TIMEOUT_S,
            env={
                "BENCH_VCPUS": str(CPU),
                "BENCH_MEM_MIB": str(MEMORY_MIB),
            },
            workdir="/app",
        )
        # The image CMD (node server.js) is the bench server. Wait for
        # readiness from inside the VM.
        ready = sb.exec(
            "node", "-e", READINESS_JS, timeout=120, workdir="/app"
        )
        ready.wait()
        if ready.returncode != 0:
            sb.terminate()
            raise RuntimeError("bench server never became ready inside the VM")
        state["sb"] = sb
        return sb, time.time() - boot_t0


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())

    def do_GET(self) -> None:  # noqa: N802 (stdlib naming)
        try:
            if self.path == "/health":
                sb, boot_s = ensure_vm()
                health = node_fetch(sb, "/health", 15)
                # On a cold boot, include the VM's internal boot time so the
                # benchmark can compare it with Cloudflare's internal measure.
                if boot_s is not None:
                    health["bootMs"] = int(boot_s * 1000)
                self._send(200, json.dumps(health))
            elif self.path == "/bench":
                sb, _ = ensure_vm()
                bench = node_fetch(sb, "/bench", 180)
                # Done: tear the VM down so the next run is cold again.
                with lock:
                    state["sb"] = None
                sb.terminate()
                self._send(200, json.dumps(bench))
            else:
                self._send(404, json.dumps({"error": "not found"}))
        except Exception as e:
            import traceback

            self._send(500, json.dumps({"error": str(e), "tb": traceback.format_exc()}))

    def log_message(self, *args) -> None:
        pass


@app.function(
    image=image,
    cpu=0.5,
    memory=512,
    scaledown_window=60,
    timeout=600,
)
@modal.web_server(port=8080)
def serve():
    # @modal.web_server requires a non-blocking body: bind the socket, then
    # serve from a background thread and let the function input return.
    server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
