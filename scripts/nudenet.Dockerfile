FROM python:3.12-slim
RUN pip install --no-cache-dir nudenet==3.4.2
ENV DETECTOR_HOST=0.0.0.0
COPY nudenet-service.py /app/nudenet-service.py
CMD ["python", "/app/nudenet-service.py"]
