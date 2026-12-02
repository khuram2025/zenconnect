# Build: docker build -t zenconnect/voice-agent services/voice-agent
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 VOICE_AGENT_ADDR=0.0.0.0:8101 \
    VOICE_AGENT_AGENTS_FILE=/app/config/agents.dev.json
COPY pyproject.toml ./
COPY voice_agent ./voice_agent
RUN pip install --no-cache-dir . && useradd --system --uid 10001 --no-create-home voiceagent
COPY config ./config
USER voiceagent
EXPOSE 8101
HEALTHCHECK --interval=30s --timeout=3s CMD python -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:8101/healthz', timeout=2)" || exit 1
CMD ["voice-agent"]
