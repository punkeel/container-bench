"""
Cloudflare Containers Benchmark — Modal provider.

Runs the exact same Dockerfile (container/Dockerfile: node:26-trixie-slim +
server.js) that the Cloudflare Worker builds, so both platforms run the same
custom image and the cold-boot comparison is apples-to-apples.

The Cloudflare Worker's hourly cron calls, in order:
  GET {url}/health  -> {"ok": true, "uptimeMs": ...}   (cold: first request)
  GET {url}/health  -> again                            (warm: hot container)
  GET {url}/bench   -> full benchmark JSON

Setup (free tier gives $30/month credits; this uses a few cents):
  docker build -t modal-cli -f providers/modal/cli.Dockerfile .
  docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" \
         -v "$PWD:/work" -w /work modal-cli token new
  docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" \
         -v "$PWD:/work" -w /work modal-cli deploy providers/modal/modal_app.py
"""

import os
import subprocess
from pathlib import Path

import modal

app = modal.App("container-bench")

CONTAINER_DIR = Path(__file__).resolve().parent.parent.parent / "container"

# Same image definition as Cloudflare builds (see container/Dockerfile).
# Modal injects its Python runtime layer on top — that is part of its
# platform cost and shows up in cold start, not in the bench numbers.
image = modal.Image.from_dockerfile(
    CONTAINER_DIR / "Dockerfile",
    context_dir=CONTAINER_DIR,
    add_python="3.12",
)

# Reported allocation for the comparison table (1 vCPU / 2 GiB, matched with
# the Cloudflare custom size). The sandbox exposes the whole host VM through
# /proc, so the configured values are passed to the bench server via env.
CPU = 1.0
MEMORY_MIB = 2048


@app.function(
    image=image,
    cpu=CPU,
    memory=MEMORY_MIB,
    # scale to zero fast: the hourly cron should always hit a cold start
    scaledown_window=60,
    timeout=300,
)
@modal.web_server(port=8080)
def serve():
    subprocess.Popen(
        ["node", "server.js"],
        cwd="/app",
        env={
            **os.environ,
            "BENCH_VCPUS": str(CPU),
            "BENCH_MEM_MIB": str(MEMORY_MIB),
        },
    )
