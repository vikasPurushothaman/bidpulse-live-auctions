FROM node:20-alpine AS build
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-alpine
WORKDIR /srv
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /srv/dist ./dist
COPY migrations ./migrations
COPY data ./data
# Photos go here, on a volume that both API servers share.
RUN mkdir uploads && chown node:node uploads
USER node
CMD ["node", "dist/server.js"]
