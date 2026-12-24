FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY data ./data
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD-SHELL wget -qO- http://127.0.0.1:$PORT/health || exit 1
CMD ["node", "src/server.js"]
