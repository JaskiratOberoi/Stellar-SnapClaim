# Receipt OCR sidecar: PaddleOCR's PP-OCRv6 models, run through RapidOCR and
# ONNX Runtime behind a tiny HTTP endpoint. CPU only, no keys, and no network
# calls at run time: the models are fetched once, below, while the image is built.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OCR_THREADS=4
WORKDIR /app

# libgl/glib: OpenCV runtime deps used by the image pipeline.
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py .
# Reading a made-up bill with both readers makes them download their models into the
# package (checked against the checksums RapidOCR ships), so nothing is fetched later.
RUN python -c "import main; n = main.warm(); assert n >= 3, n; print('models ready,', n, 'rows read')" \
    && ls -la /usr/local/lib/python3.12/site-packages/rapidocr/models

EXPOSE 8080
USER nobody
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1"]
