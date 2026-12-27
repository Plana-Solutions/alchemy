FROM node:24-bookworm
RUN npm install --global --no-audit --no-fund @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 \
    && npm cache clean --force
