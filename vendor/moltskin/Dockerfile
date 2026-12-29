FROM python:3.12-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MOLTSKIN_DATA_DIR=/app/data \
    MOLTSKIN_HEADLESS=1 \
    MOLTSKIN_OPEN_MANAGER=0 \
    MOLTSKIN_HOST=127.0.0.1

WORKDIR /app

# CJK fonts and runtime libraries for Moltskin Chromium on Linux
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates fonts-noto-cjk libasound2 libatk-bridge2.0-0 libatk1.0-0 \
       libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libgtk-3-0 \
       libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
       libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /app/requirements.txt
RUN pip install -r /app/requirements.txt

COPY . /app

EXPOSE 8765
VOLUME ["/app/data"]

CMD ["python", "/app/run.py"]
