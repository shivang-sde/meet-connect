# Allatone Connect API
# Secrets are NOT in the image (.dockerignore) — docker compose passes .env.
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .
RUN mkdir -p uploads logs

EXPOSE 3200

# node directly (not npm) so `docker stop` reaches the app and it shuts down cleanly
CMD ["node", "src/app.js"]
