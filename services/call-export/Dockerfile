FROM python:3.13-alpine
# Optional exports that leave the appliance (3CX CDR Active Socket, CSAT webhook). Off unless switched on by
# environment AND per company in the database; see README.md. deploy/compose runs it with --profile exports.
# tzdata: company time zones for the CDR line (Alpine has no system zone files)
RUN pip install --no-cache-dir "psycopg[binary]==3.2.9" tzdata
WORKDIR /app
COPY call_export.py threecx_cdr.py ./
USER 65534:65534
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "call_export.py"]
