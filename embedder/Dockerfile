FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/models \
    MODEL_DIR=/models

RUN groupadd --gid 10001 appgroup \
    && useradd --uid 10001 --gid appgroup --shell /usr/sbin/nologin --create-home appuser \
    && mkdir -p /models /app \
    && chown -R appuser:appgroup /models /app

WORKDIR /app

RUN pip install --no-cache-dir \
    "fastapi>=0.115.0,<1.0" \
    "uvicorn[standard]>=0.32.0,<1.0" \
    "pydantic>=2.10.0,<3.0" \
    "numpy>=2.0.0,<3.0" \
    "onnxruntime>=1.20.0,<2.0" \
    "tokenizers>=0.20.0,<1.0" \
    "huggingface-hub>=0.25.0,<2.0"

COPY server.py /app/server.py
RUN chown appuser:appgroup /app/server.py

USER appuser
EXPOSE 8081

CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8081"]
