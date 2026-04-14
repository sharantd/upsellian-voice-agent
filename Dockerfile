FROM node:20-slim
WORKDIR /app

COPY package.json ./
COPY server/package.json ./server/package.json
RUN npm install

COPY . .

EXPOSE 3000
CMD ["npm", "run", "start"]
