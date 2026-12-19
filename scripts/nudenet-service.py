"""Single-request NudeNet 320n CPU service. No user images are stored."""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import cv2
import numpy as np
import nudenet
import onnxruntime as ort
from nudenet import NudeDetector


class CpuDetector(NudeDetector):
    # NudeNet 3.4.2 doesn't forward session options in its constructor.
    def __init__(self):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        model = Path(nudenet.__file__).with_name("320n.onnx")
        self.onnx_session = ort.InferenceSession(
            str(model), options, providers=["CPUExecutionProvider"]
        )
        self.input_width = self.input_height = 320
        self.input_name = self.onnx_session.get_inputs()[0].name


cv2.setNumThreads(1)
detector = CpuDetector()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/health":
            return self.send_error(404)
        self.respond({"status": "healthy", "model": "320n",
                      "providers": detector.onnx_session.get_providers()})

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
            # NudeNet pads to a square before resizing. Bound that allocation for long photos.
            longest = max(image.shape[:2])
            if longest > 1280:
                shape = tuple(max(1, round(n * 1280 / longest)) for n in image.shape[1::-1])
                image = cv2.resize(image, shape, interpolation=cv2.INTER_AREA)
            scores = {}
            for item in detector.detect(image):
                label = item["class"]
                scores[label] = max(scores.get(label, 0), float(item["score"]))
        except Exception:
            return self.send_error(422)
        self.respond(scores)

    def respond(self, result):
        body = json.dumps(result, allow_nan=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    HTTPServer((os.getenv("DETECTOR_HOST", "127.0.0.1"),
                int(os.getenv("DETECTOR_PORT", "8001"))), Handler).serve_forever()
