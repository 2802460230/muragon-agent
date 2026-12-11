# Public demo image. Railway builds this automatically when it finds a Dockerfile.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ENV PUBLIC=1
EXPOSE 3000
CMD ["npx", "tsx", "scripts/serve.ts"]
