FROM ghcr.io/huggingface/text-embeddings-inference:cpu-1.8@sha256:8de25e75ce39617f17f2f6c77d60a4f75b65e779ed5005420eb1400072a15c1c AS tei
# Use TEI's existing Debian libraries for a build-only Python downloader.
FROM tei AS weights
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY deploy/embedding/model-manifest.json /build/model-manifest.json
COPY deploy/embedding/download-model.py /build/download-model.py
RUN python3 /build/download-model.py /build/model-manifest.json /models/bge-m3
FROM tei
COPY --from=weights /models/bge-m3 /models/bge-m3
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 DO_NOT_TRACK=1
ENTRYPOINT ["text-embeddings-router"]
CMD ["--model-id","/models/bge-m3","--port","8080","--hostname","0.0.0.0","--dtype","float32","--pooling","cls","--max-client-batch-size","32","--max-batch-tokens","2048","--auto-truncate","--max-concurrent-requests","4","--tokenization-workers","4","--json-output","--disable-spans"]
