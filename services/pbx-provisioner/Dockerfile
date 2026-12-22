FROM python:3.13-alpine
RUN pip install --no-cache-dir nats-py==2.10.0 "psycopg[binary]==3.2.9" "cryptography==51.0.1"
WORKDIR /app
COPY trunksecrets.py ./
COPY render.py groups.py features.py pbx_provisioner.py vm_deposit.lua ./
# Runs as the VM's ubuntu user (uid 1000) so it can write the generated config and the
# 600 credentials file it shares with the host.
USER 1000:1000
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "pbx_provisioner.py"]
