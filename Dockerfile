FROM oven/bun:1.4 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:web && bun run export-schema

FROM oven/bun:1.4-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
ENV PUBLIC_URL=https://geckostrategy.fly.dev
ENV RECORDER=1
COPY --from=build /app /app
RUN mkdir -p /data && chown bun:bun /data && ln -s /data /app/data
USER bun
EXPOSE 8787
VOLUME /data
CMD ["bun", "run", "src/server/main.ts"]
