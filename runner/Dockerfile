# A remote session's container: Claude Code, git, restic and the Tail client, running as the unprivileged "node"
# user. Built by the runner, once per Tail version (docker build -f runner/Dockerfile <repo>).
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bzip2 openssh-client \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.325 && npm cache clean --force

WORKDIR /opt/tail
COPY package.json ./
# The Agent SDK: one Claude Code session per remote session, with questions and permissions passed to the dashboard.
RUN npm install --omit=dev --no-audit --no-fund @anthropic-ai/claude-agent-sdk@0.3.325 && npm cache clean --force
COPY shared ./shared
COPY client ./client
COPY runner/agent.js ./runner/agent.js
# restic, pinned and checked against its SHA-256 (the list the PCs use).
RUN node -e "import('/opt/tail/client/binaries.js').then(m => m.ensureBinary('restic', { dir: '/opt/tail/bin' }))"

# The key and the session token in memory (the runner mounts a small tmpfs on /run/tail); the restore staging and
# the restic cache, which can be large, on the container's own disk (gone with it).
ENV TAIL_BIN_DIR=/opt/tail/bin TAIL_CONFIG_DIR=/home/node/.config/0effort-tail TAIL_SECRET_DIR=/run/tail TAIL_REMOTE_SESSION=1 DISABLE_AUTOUPDATER=1
USER node
WORKDIR /home/node/work
CMD ["node", "/opt/tail/runner/agent.js"]
