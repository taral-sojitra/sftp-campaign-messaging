# syntax=docker/dockerfile:1.7
# One recipe for every service and tool:
#   docker build --build-arg APP=all -t scm .          # every service and AWS tool (what AWS runs)
#   docker build --build-arg APP=<name> -t scm-<name> .  # just one, e.g. for a quick local check
# <name> is a folder in apps/ (a service) or a script in scripts/ (e.g. db-migrate). At run
# time the APP environment variable picks the entry point: APP=sender runs sender/main.mjs.
# In AWS one image serves every ECS task definition; each sets its own APP.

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
COPY --from=build /src/dist/ ./
# Set PG_SSL_CA to an empty value when running against the local (non-TLS) PostgreSQL.
ENV NODE_ENV=production \
    PG_SSL_CA=/etc/ssl/rds-global-bundle.pem \
    APP=${APP}
USER node
# exec: node gets SIGTERM directly, so services finish their work before ECS stops them.
CMD ["sh", "-c", "test -f \"$APP/main.mjs\" || { echo \"Set APP to one of: $(ls -d */ | tr -d / | tr '\\n' ' ')\" >&2; exit 64; }; exec node --enable-source-maps \"$APP/main.mjs\""]
