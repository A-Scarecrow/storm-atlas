"""Serve this copy of the Storm Atlas site on Windows using Python's standard library."""

from concurrent.futures import ThreadPoolExecutor
import errno
import hashlib
from http.client import HTTPConnection, HTTPException
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import socket
import sys
from threading import Thread
import webbrowser


HOST = "127.0.0.1"
PORTS = range(8000, 8020)
PROBE_PATH = "/__storm_atlas_local_session"
PROBE_HEADER = "X-Storm-Atlas-Session"


class AtlasServer(ThreadingHTTPServer):
    # Windows-specific exclusive binding keeps another service on the same port intact.
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def open_browser(url):
    if os.environ.get("STORM_ATLAS_NO_OPEN") == "1":
        return
    try:
        if not webbrowser.open(url):
            print(f"请在浏览器手动打开 {url}", flush=True)
    except (OSError, webbrowser.Error):
        print(f"请在浏览器手动打开 {url}", flush=True)


def matches_running_site(port, fingerprint):
    connection = HTTPConnection(HOST, port, timeout=0.35)
    try:
        connection.request("HEAD", PROBE_PATH)
        response = connection.getresponse()
        return response.status == 204 and response.getheader(PROBE_HEADER) == fingerprint
    except (OSError, HTTPException):
        return False
    finally:
        connection.close()


def run():
    root = Path(__file__).resolve().parents[2]
    dist = root / "dist"
    if not (dist / "index.html").is_file():
        print("缺少 dist/index.html。请按 README 的构建步骤准备网页。", file=sys.stderr)
        return 1

    if not (root / "data/ibtracs/index.json").is_file():
        print("缺少项目根目录下的 data 运行数据。请保留完整提交包。", file=sys.stderr)
        return 1
    session_id = os.path.normcase(str(root)) + "|dist+data"
    fingerprint = hashlib.sha256(session_id.encode("utf-8")).hexdigest()

    class AtlasHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=dist, **kwargs)

        def translate_path(self, path):
            relative = Path(super().translate_path(path)).relative_to(dist)
            if relative.parts[:1] == ("data",):
                return os.fspath(root / relative)
            return os.fspath(dist / relative)

        def do_HEAD(self):
            if self.path != PROBE_PATH:
                return super().do_HEAD()
            self.send_response_only(204)
            self.send_header(PROBE_HEADER, fingerprint)
            self.end_headers()

    # Check every advertised port so a prior fallback session is reused even if 8000 is now free.
    with ThreadPoolExecutor(max_workers=8) as probes:
        running = probes.map(lambda port: matches_running_site(port, fingerprint), PORTS)
        reusable = next((port for port, match in zip(PORTS, running) if match), None)
    if reusable is not None:
        url = f"http://{HOST}:{reusable}/"
        print(f"此目录的网页已运行。访问 {url}")
        open_browser(url)
        return 0

    for port in PORTS:
        try:
            server = AtlasServer((HOST, port), AtlasHandler)
        except OSError as error:
            unavailable = error.errno in (errno.EACCES, errno.EADDRINUSE)
            if not unavailable and getattr(error, "winerror", None) not in (10013, 10048):
                raise
            # Another launch may have acquired the port after the preflight check.
            if matches_running_site(port, fingerprint):
                url = f"http://{HOST}:{port}/"
                print(f"此目录的网页已运行。访问 {url}")
                open_browser(url)
                return 0
            continue

        with server:
            url = f"http://{HOST}:{port}/"
            if port != PORTS.start:
                print(f"默认端口 8000 不可用，当前使用 {port}。")
            print(f"风暴纪元 · {url}")
            print("按 Ctrl+C 关闭本窗口启动的网页服务。", flush=True)
            Thread(target=open_browser, args=(url,), daemon=True).start()
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                print("\n风暴纪元本地服务已停止。")
        return 0

    print("8000–8019 端口均不可用。请释放您自己的本地端口后重试。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(run())
