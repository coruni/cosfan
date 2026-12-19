# syntax=docker/dockerfile:1
FROM python:3.12-slim
# Install runtime dependencies only. The package also declares Nuitka for building executables.
RUN pip install --no-cache-dir numpy pillow fastapi uvicorn onnxruntime python-multipart opencv-python-headless \
    && pip install --no-cache-dir --no-deps nsfwpy==0.1.6
# Verify the actual ONNX weights, not the Git LFS pointer.
ADD --checksum=sha256:f26a12e393783acb47cd8f6645027b989d4f7aa0712f70d55eb4a1681e5d153a https://media.githubusercontent.com/media/HG-ha/nsfwpy/main/model/m2model.onnx /models/m2model.onnx
ENV NSFWPY_ONNX_MODEL=/models/m2model.onnx NSFWPY_MODEL_TYPE=m2 NSFWPY_INTRA_THREADS=1 NSFWPY_INTER_THREADS=1
CMD ["python", "-m", "uvicorn", "nsfwpy.api:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
