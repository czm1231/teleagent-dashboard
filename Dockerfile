FROM docker.m.daocloud.io/library/node:22-alpine

# 时区数据：国内 apk 镜像源当前都不稳定（中科大/北外 403、阿里云/腾讯云超时），
# 所以加 60 秒超时并允许失败——装不上也不阻塞构建；Node 自带 ICU 时区，
# 代码里的时间格式化也都显式传 timeZone: 'Asia/Shanghai'
RUN (sed -i 's#dl-cdn.alpinelinux.org#mirrors.aliyun.com#g' /etc/apk/repositories \
    && timeout 60 apk add --no-cache tzdata \
    && cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone) \
    || echo "跳过 tzdata：镜像源不可达，使用 Node 内置 ICU 时区"

ENV TZ=Asia/Shanghai NODE_ENV=production

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --registry=https://registry.npmjs.org && npm cache clean --force
COPY . .

ENV PORT=8580
ENV HOST=0.0.0.0
EXPOSE 8580
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8580/api/auth/me >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
