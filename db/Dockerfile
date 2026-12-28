# Nexus migrate job image (S0-03; the rules are in docs/12 section 6). Build from the repository root:
#   docker build -f db/Dockerfile -t nexus-migrate .
#
# Runs as the Container Apps job `migrate` (infra/modules/migrateJob.bicep) as an administrator of the
# server (its managed identity, signed in with an Entra token: DATABASE_AUTH=entra), so it holds only the migrations, the seeds and db/docker/migrate-job.mjs, which can go forward
# only: `down` and `redo` are not in this image.
# No ARG, no secret and no .env: build arguments and ENV values stay readable in the finished image.

# --- build: full toolchain, thrown away afterwards ---
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /repo
RUN apt-get update \
  && apt-get install --yes --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*
COPY . .
# Stops the build if a local settings file got into the build context (docs/12 section 6).
RUN test -z "$(find . -name '.env*' ! -name '.env.example' -print -quit)"
# The pnpm version is the one in package.json ("packageManager"), so it is written in one place only.
RUN npm install --global "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")"
# Install scripts stay off: nothing in this build needs one.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@nexus/db..."
RUN pnpm --filter "@nexus/db..." build
# The package with production dependencies only.
RUN pnpm --filter @nexus/db deploy --prod --ignore-scripts /out

# --- final: no shell, no package manager, not root ---
FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e
WORKDIR /app
ENV NODE_ENV=production NO_COLOR=1
COPY --from=build /usr/bin/tini-static /usr/bin/tini
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
# The SQL is read from beside dist/ (db/src/admin/paths.ts).
COPY --from=build /repo/db/migrations ./migrations
# Only the seeds that dev and prod run (db/src/admin/seed.ts). Never dev-login-roles.sql: it creates logins
# without a password, for a local machine only.
COPY --from=build \
  /repo/db/seeds/datoms-parameters.sql \
  /repo/db/seeds/dev-datoms-scope.sql \
  /repo/db/seeds/dev-roles.sql \
  /repo/db/seeds/dev-sample-projects.sql \
  ./seeds/
COPY --from=build /repo/db/roles.sql ./roles.sql
COPY --from=build /repo/db/docker/migrate-job.mjs ./docker/migrate-job.mjs
USER 65532:65532
# The job signs in with a token (or, in the password mode, gets PGPASSWORD). Never put a shell, `env`, `printenv` or `set -x` here: console output goes to
# Log Analytics. Arguments of the job are added to this command (see migrate-job.mjs).
ENTRYPOINT ["/usr/bin/tini", "--", "/nodejs/bin/node", "docker/migrate-job.mjs"]
