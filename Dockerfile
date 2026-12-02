# syntax=docker/dockerfile:1.7
# One recipe for every service and tool:
#   docker build --build-arg APP=<name> -t scm-<name> .
# <name> is a folder in apps/ (a service) or a script in scripts/ (e.g. db-migrate).
# The same image runs on ECS Fargate in AWS and against the local stack.

FROM node:24-alpine AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
ARG APP
RUN test -n "$APP" && node scripts/build-app.mjs "$APP"

FROM node:24-alpine
ARG APP
WORKDIR /app
# Amazon RDS CA bundle: verified TLS to RDS PostgreSQL and DocumentDB.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-global-bundle.pem
COPY --from=build /src/dist/${APP}/ ./
# Set PG_SSL_CA to an empty value when running against the local (non-TLS) PostgreSQL.
ENV NODE_ENV=production \
    PG_SSL_CA=/etc/ssl/rds-global-bundle.pem
USER node
CMD ["node", "--enable-source-maps", "main.mjs"]
