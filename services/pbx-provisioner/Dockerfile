FROM python:3.13-alpine
RUN pip install --no-cache-dir nats-py==2.10.0 "psycopg[binary]==3.2.9" "cryptography==51.0.1"
WORKDIR /app
COPY render.py groups.py features.py pbx_provisioner.py trunksecrets.py vm_deposit.lua ./
# Runs as the VM's ubuntu user (uid 1000) so it can write the generated config and the
# 600 credentials file it shares with the host.
USER 1000:1000
# recorded system prompts and the Arabic phrases, copied to the generated config where FreeSWITCH and pbx-control read them
COPY sounds ./sounds
COPY lang ./lang
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "pbx_provisioner.py"]
