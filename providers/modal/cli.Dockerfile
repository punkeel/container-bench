# Pinned Modal CLI image, so we don't install anything globally.
# Build:  docker build -t modal-cli -f providers/modal/cli.Dockerfile .
# Run:    docker run --rm -v "$HOME/.modal.toml:/root/.modal.toml" -v "$PWD:/work" -w /work modal-cli <args>
FROM python:3.12-slim
RUN pip install --no-cache-dir modal
ENTRYPOINT ["modal"]
