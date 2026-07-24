from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import struct
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

from cleaner import VideoFormatError, clean_video_with_ffmpeg, find_ffmpeg, inspect_video


ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
MAX_BYTES = 512 * 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    server_version = "CleanFrame/1.0"

    def log_message(self, fmt: str, *args) -> None:
        print(f"[{self.log_date_time_string()}] {fmt % args}")

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        request_path = unquote(urlparse(self.path).path)
        if request_path == "/api/status":
            ffmpeg = find_ffmpeg()
            self.send_json(200, {"ffmpeg": bool(ffmpeg)})
            return
        relative = "index.html" if request_path == "/" else request_path.lstrip("/")
        target = (PUBLIC / relative).resolve()
        if PUBLIC not in target.parents or not target.is_file():
            self.send_error(404)
            return
        body = target.read_bytes()
        mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", f"{mime}; charset=utf-8" if mime.startswith("text/") else mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        if self.path not in ("/api/inspect", "/api/clean"):
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 1 <= length <= MAX_BYTES:
            self.send_json(413, {"error": "Choose an MP4 file smaller than 512 MB."})
            return
        source = self.rfile.read(length)
        try:
            if self.path == "/api/inspect":
                self.send_json(200, inspect_video(source))
                return
            output, report = clean_video_with_ffmpeg(source)
        except (VideoFormatError, struct.error, IndexError) as error:
            self.send_json(422, {"error": str(error) or "This MP4 structure is not supported."})
            return
        filename = os.path.basename(self.headers.get("X-Filename", "video.mp4"))
        stem = Path(filename).stem or "video"
        safe_name = "".join(ch for ch in stem if ch.isalnum() or ch in " -_.")[:120].strip() or "video"
        report_header = base64.urlsafe_b64encode(json.dumps(report).encode()).decode()
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(output)))
        self.send_header("Content-Disposition", f'attachment; filename="{safe_name}-clean.mp4"')
        self.send_header("X-Cleaner-Report", report_header)
        self.send_header("Access-Control-Expose-Headers", "X-Cleaner-Report, Content-Disposition")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(output)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the CleanFrame local video metadata cleaner")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"CleanFrame is ready at http://{args.host}:{args.port}")
    print("Your videos stay on this computer. Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
