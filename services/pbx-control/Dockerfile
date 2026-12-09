FROM python:3.13-alpine
# psycopg: trunk_events (028), written as zen_pbx_provisioner
RUN pip install --no-cache-dir nats-py==2.10.0 "psycopg[binary]==3.2.9"
WORKDIR /app
COPY pbx_control.py ivr.py extstatus.py featurecodes.py vmretention.py ./
USER 65534:65534
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "pbx_control.py"]
