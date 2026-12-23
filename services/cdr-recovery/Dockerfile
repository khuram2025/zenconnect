FROM python:3.13-alpine
# Loads the call records PostgreSQL refused (README.md). Starts as root only to become the owner of FreeSWITCH's
# folder: the files in it are readable for that user alone, and its number comes from the FreeSWITCH image.
RUN pip install --no-cache-dir "psycopg[binary]==3.2.9"
WORKDIR /app
COPY cdr_recovery.py ./
ENV PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-u", "cdr_recovery.py"]
