FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY data ./data
ENV PORT=3000
EXPOSE 3000
CMD ["node", "src/server.js"]
