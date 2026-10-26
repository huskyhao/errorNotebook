FROM python:3.12-slim AS dependencies
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

FROM dependencies AS paddle-dependencies
RUN apt-get update && apt-get install -y --no-install-recommends libglib2.0-0 libgl1 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
COPY requirements-paddleocr.txt ./
RUN pip install --no-cache-dir -r requirements-paddleocr.txt
COPY requirements-paddleocr.lock.txt ./
RUN pip install --no-cache-dir -r requirements-paddleocr.lock.txt
ENV HOME=/home/ocr PADDLE_PDX_CACHE_HOME=/home/ocr/.paddlex \
    PADDLE_PDX_MODEL_SOURCE=BOS PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True DISABLE_MODEL_SOURCE_CHECK=True OMP_NUM_THREADS=4
RUN mkdir -p /home/ocr/.paddlex && chown -R 65534:65534 /home/ocr

# Explicit target keeps the existing remote-provider server image lightweight.
FROM dependencies AS base
COPY app ./app
RUN mkdir -p /app/app/.log && chown -R 65534:65534 /app/app/.log
EXPOSE 8001
USER 65534:65534
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001"]

FROM paddle-dependencies AS paddleocr
COPY app ./app
RUN mkdir -p /app/app/.log && chown -R 65534:65534 /app/app/.log
EXPOSE 8001
USER 65534:65534
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001"]
