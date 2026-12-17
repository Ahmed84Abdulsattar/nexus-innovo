# Nexus worker image (S0-03; the rules are in docs/12 section 6). Build from the repository root:
#   docker build -f apps/worker/Dockerfile -t nexus-worker .
#
# No ARG, no secret and no .env: build arguments and ENV values stay readable in the finished image.
# All settings arrive at run time from Container Apps (infra/modules/containerApps.bicep).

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
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@nexus/worker..."
RUN pnpm --filter "@nexus/worker..." build
# The app with production dependencies only.
RUN pnpm --filter @nexus/worker deploy --prod --ignore-scripts /out
# Dev runs on recorded DATOMS answers (DATOMS_LIVE=false, ADR 0005). The client reads them from
# `fixtures/` beside its `dist/`, and `pnpm deploy` copies only `dist/`, so they are added here. Prod
# runs this same image and refuses fixtures at start-up (apps/worker/src/config/env.ts). Accepted in the
# security review (L6): prod must run the very image that ran in dev, and the recordings hold no token.
RUN cp -r packages/datoms-client/fixtures "$(readlink -f /out/node_modules/.pnpm/node_modules/@nexus/datoms-client)/fixtures"
# Fails the build if the worker could not read them.
RUN cd /out && node --input-type=module -e "const { realpathSync } = await import('node:fs'); const { createDatomsConnector } = await import(realpathSync('node_modules/@nexus/connectors-datoms') + '/dist/index.js'); createDatomsConnector({ env: {}, maxShare: 0.1, maxShareCeiling: 0.1 });"

# --- final: no shell, no package manager, not root ---
FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e
WORKDIR /app
# NO_COLOR: Nest's logger otherwise writes colour codes, which break log searches and alert rules.
ENV NODE_ENV=production NO_COLOR=1
COPY --from=build /usr/bin/tini-static /usr/bin/tini
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
USER 65532:65532
# tini is process 1 and passes SIGTERM to the worker, which stops its schedule, waits up to 30 s for a
# running job and then gives the leader lock back. containerApps.bicep allows 60 s for this.
# Never put a shell, `env`, `printenv` or `set -x` here: console output goes to Log Analytics.
ENTRYPOINT ["/usr/bin/tini", "--", "/nodejs/bin/node", "dist/main.js"]
