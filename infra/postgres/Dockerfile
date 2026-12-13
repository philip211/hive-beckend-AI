# The hive's Postgres: the official Debian image plus what the hive itself needs.
#  - WAL-G: continuous archiving of the write-ahead log and base backups to S3-compatible storage,
#    encrypted with libsodium before they leave the machine (slice 3);
#  - HypoPG: hypothetical indexes, so the storage advisor can ask the planner before building one (ADR-0009);
#  - pgvector: vector columns for the storage evolution's JSONB/embedding paths (ADR-0009);
#  - hive-restore: restores a base backup and replays the log up to a moment, for restore drills and
#    point-in-time copies.
# Debian, not Alpine: WAL-G ships glibc binaries and PGDG packages both extensions.
FROM postgres:17-bookworm

ARG WALG_VERSION=v3.0.10
ARG WALG_SHA256=ef16ca5fc079feab65c79cfdb75d80ce0d84622a3ab25b1fd2c8a3b9f1e0d9e5

RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-17-hypopg postgresql-17-pgvector curl ca-certificates \
 && curl -fsSL -o /usr/local/bin/wal-g "https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-22.04-amd64" \
 && echo "${WALG_SHA256}  /usr/local/bin/wal-g" | sha256sum -c - \
 && chmod 755 /usr/local/bin/wal-g \
 && apt-get purge -y --auto-remove curl \
 && rm -rf /var/lib/apt/lists/*

COPY hive-restore.sh /usr/local/bin/hive-restore
RUN sed -i 's/\r$//' /usr/local/bin/hive-restore && chmod 755 /usr/local/bin/hive-restore
