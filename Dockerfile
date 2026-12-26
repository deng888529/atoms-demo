# Atoms Demo — zero-dependency Node.js app (built-in node:sqlite needs Node >= 22.13)
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    ATOMS_DATA_DIR=/app/data

COPY package.json ./
COPY server ./server
COPY public ./public
COPY docs ./docs
COPY README.md .env.example ./

# SQLite data directory (attach a persistent disk here if the platform supports it)
RUN mkdir -p /app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
