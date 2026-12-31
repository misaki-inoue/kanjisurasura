import socket
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path

import pytest

APP_DIR = Path(__file__).resolve().parents[2] / "kanji-app"
STARTUP_SECONDS = 30


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_until_ready(server: subprocess.Popen[bytes], url: str) -> None:
    deadline = time.monotonic() + STARTUP_SECONDS
    while time.monotonic() < deadline:
        if server.poll() is not None:
            pytest.fail(f"vite preview exited with code {server.returncode}")
        try:
            with urllib.request.urlopen(url, timeout=2):
                return
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            time.sleep(0.2)
    pytest.fail(f"{url} was not ready after {STARTUP_SECONDS} seconds")


@pytest.fixture(scope="session")
def base_url(base_url: str | None) -> Iterator[str]:
    if base_url:
        yield base_url
        return
    if not (APP_DIR / "dist" / "index.html").is_file():
        pytest.fail("kanji-app/dist is missing: run npm ci and npm run build first")
    port = free_port()
    url = f"http://127.0.0.1:{port}"
    command = [
        "node_modules/.bin/vite",
        "preview",
        "--host=127.0.0.1",
        f"--port={port}",
        "--strictPort",
    ]
    server = subprocess.Popen(command, cwd=APP_DIR)
    try:
        wait_until_ready(server, url)
        yield url
    finally:
        server.terminate()
        server.wait(timeout=10)
