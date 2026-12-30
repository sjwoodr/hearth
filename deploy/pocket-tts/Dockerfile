# Pocket TTS (Kyutai, github.com/kyutai-labs/pocket-tts) for hearth's reading aloud (README "Listen",
# server/pocket-tts.ts). One language's model per container, on the CPU: `--language english` (the
# default here) or `--language french`. The weights and the catalog's voices are downloaded at build
# time, so the pod needs no internet and is ready in seconds.
#   docker build -f deploy/pocket-tts/Dockerfile -t hearth-pocket-tts .
#   docker run -p 8890:8000 hearth-pocket-tts --language english
FROM python:3.12-slim

ARG POCKET_TTS_VERSION=4.0.1
ARG TORCH_VERSION=2.15.0
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 HF_HOME=/opt/hf PYTHONUNBUFFERED=1

# PyTorch's CPU wheels first: from the default index it pulls ~3 GB of CUDA libraries. tokenizers stays below 1.0:
# pocket-tts 4.0.1 asks for >=0.21 and calls Tokenizer.get_vocab_size(), which 1.0 dropped (the build broke on
# 2026-12-29 when 1.0.1 came out).
RUN pip install --index-url https://download.pytorch.org/whl/cpu "torch==${TORCH_VERSION}" \
 && pip install "pocket-tts==${POCKET_TTS_VERSION}" "tokenizers==0.23.3"

COPY deploy/pocket-tts/prefetch.py /opt/prefetch.py
RUN python /opt/prefetch.py && chmod -R a+rX /opt/hf
# Everything is on disk now; never reach Hugging Face at run time.
ENV HF_HUB_OFFLINE=1

# Who made what's inside, and under which licence (the weights and voices need credit: CC BY 4.0). Last,
# so the slow layers above keep their cache.
COPY deploy/pocket-tts/NOTICE /opt/NOTICE
LABEL org.opencontainers.image.description="Kyutai's Pocket TTS for hearth's reading aloud. Credits and licences: /opt/NOTICE (MIT code; CC BY 4.0 weights; voices CC BY 4.0 and CC0)"

USER 1000
EXPOSE 8000
# int8 (--quantize): measured on the mini PC's CPU, French went from 3.1x to 6.8x faster than real time.
ENTRYPOINT ["pocket-tts", "serve", "--host", "0.0.0.0", "--port", "8000", "--quantize"]
CMD ["--language", "english"]
