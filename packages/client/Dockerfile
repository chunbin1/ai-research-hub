FROM node:24-alpine AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9 --activate

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/client/package.json ./packages/client/
COPY packages/server/package.json ./packages/server/
RUN pnpm install --frozen-lockfile --filter @arh/client

COPY packages/client ./packages/client
# 加上 KaTeX 之后，vite 在 rendering chunks 时会超过镜像里 Node 默认大约
# 512MB 的堆（部署日志：Reached heap limit，约 480MB）。只抬构建这一步。
ENV NODE_OPTIONS=--max-old-space-size=2048
RUN pnpm --filter @arh/client build

FROM nginx:alpine
COPY --from=builder /app/packages/client/dist /usr/share/nginx/html
COPY packages/client/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
