FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --chown=node:node . .
RUN mkdir -p uploads logs /recordings && chown -R node:node /app /recordings

USER node

EXPOSE 3200

CMD ["node", "src/app.js"]
