FROM python:3.13-alpine
RUN pip install --no-cache-dir websockets==15.0.1
WORKDIR /app
COPY media_gateway.py ./
USER 65534:65534
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "media_gateway.py"]
