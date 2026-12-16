# Build from the checkout root. Mount the server data directory read-only at /data.
FROM python:3.12-slim

WORKDIR /app

# Deps first for layer caching.
COPY services/catalog-api/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# App code.
COPY services/catalog-api/main.py .

ENV CATALOG_JSON_PATH=/data/models.json

EXPOSE 8083

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://localhost:8083/health').status==200 else 1)" || exit 1

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8083"]
