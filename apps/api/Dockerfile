# Nexus API image (S0-03; the rules are in docs/12 section 6). Build from the repository root:
#   docker build -f apps/api/Dockerfile -t nexus-api .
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
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@nexus/api..."
# The API's own build runs scripts/check-api-dist.mjs and fails if the local sign-in code is in dist (Q50).
RUN pnpm --filter "@nexus/api..." build
# The app with production dependencies only.
RUN pnpm --filter @nexus/api deploy --prod --ignore-scripts /out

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
EXPOSE 3000
# tini is process 1, passes SIGTERM on to node and reaps child processes. On SIGTERM the API finishes its
# running requests and closes (apps/api/src/common/http/shutdown.ts, Q291); a running CSV export is cut within
# 55 s (EXPORT_SHUTDOWN_CUT_MS), and the platform waits 75 s for all of it.
# Never put a shell, `env`, `printenv` or `set -x` here: console output goes to Log Analytics.
ENTRYPOINT ["/usr/bin/tini", "--", "/nodejs/bin/node", "dist/main.js"]
