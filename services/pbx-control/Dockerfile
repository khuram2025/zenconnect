FROM python:3.13-alpine
# psycopg: trunk_events (028), written as zen_pbx_provisioner
RUN pip install --no-cache-dir nats-py==2.10.0 "psycopg[binary]==3.2.9"
WORKDIR /app
COPY trunkmonitor.py sipcapture.py pbx_control.py ivr.py denials.py monitor.py extstatus.py featurecodes.py vmretention.py queuenotify.py csat.py phonecalls.py voicemailtext.py queueannounce.py phonealerts.py ./
# mail spool for queue notifications and voicemail e-mail (named volume zc_notify_spool takes this owner)
RUN mkdir -p /spool && chown 65534:65534 /spool && chmod 700 /spool
USER 65534:65534
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "pbx_control.py"]
