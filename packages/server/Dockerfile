FROM node:24-alpine AS builder

WORKDIR /app

# better-sqlite3 是原生模块 — alpine 需要编译工具链(g++ 支持 c++20,可源码构建)
RUN apk add --no-cache python3 make g++
RUN corepack enable && corepack prepare pnpm@9 --activate

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/server/package.json ./packages/server/
COPY packages/client/package.json ./packages/client/
RUN pnpm install --frozen-lockfile --filter @arh/server

# 复制服务端源码与运维脚本，并打包到独立的 /out 目录（保留 devDependencies 中的 tsx/typescript）
COPY packages/server ./packages/server
RUN pnpm --filter @arh/server deploy --legacy /out

FROM node:24-alpine

# 运行阶段不包含 python3/make/g++ 编译工具链，仅安装轻量降权工具 su-exec
RUN apk add --no-cache su-exec

WORKDIR /app

COPY --from=builder --chown=node:node /out ./
RUN mkdir -p /app/data && chown node:node /app/data

# 启动时修正存量 server_data 挂载卷属主并降权为 node 运行，兼容旧版 root 数据卷平滑升级
RUN printf '#!/bin/sh\nset -e\nmkdir -p /app/data\nchown -R node:node /app/data\nexec su-exec node "$@"\n' > /usr/local/bin/docker-entrypoint.sh \
  && chmod +x /usr/local/bin/docker-entrypoint.sh

ENV NODE_ENV=production
EXPOSE 3001

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["./node_modules/.bin/tsx", "src/index.ts"]
