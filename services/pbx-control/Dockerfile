FROM python:3.13-alpine
RUN pip install --no-cache-dir nats-py==2.10.0
WORKDIR /app
COPY pbx_control.py ivr.py extstatus.py ./
USER 65534:65534
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "pbx_control.py"]
