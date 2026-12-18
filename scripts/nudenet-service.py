"""Optional local NudeNet companion. Receives raw image bytes and keeps no files."""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

import cv2
import numpy as np
from nudenet import NudeDetector

detector = NudeDetector()


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/detect":
            return self.send_error(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > 32 * 1024 * 1024:
                return self.send_error(413)
            data = np.frombuffer(self.rfile.read(size), dtype=np.uint8)
            image = cv2.imdecode(data, cv2.IMREAD_COLOR)
            if image is None:
                return self.send_error(422)
            scores = {}
            for item in detector.detect(image):
                label = item["class"]
                scores[label] = max(scores.get(label, 0), float(item["score"]))
            body = json.dumps(scores, allow_nan=False).encode()
        except Exception:
            return self.send_error(422)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    HTTPServer((os.getenv("DETECTOR_HOST", "127.0.0.1"),
                int(os.getenv("DETECTOR_PORT", "8001"))), Handler).serve_forever()
