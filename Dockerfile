FROM node:22-alpine
WORKDIR /app
COPY server.mjs package.json ./
ENV X402_BASE=http://186.244.245.80/x402
CMD ["node", "server.mjs"]
