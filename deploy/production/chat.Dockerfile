FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS build
WORKDIR /src/WhaleClient/web
COPY WhaleClient/web/package.json WhaleClient/web/bun.lock ./
RUN bun install --frozen-lockfile
COPY WhaleClient/web/ ./
COPY VERSION /src/VERSION
RUN DS_API_ORIGIN='' bun run build

FROM nginx:1.28-alpine
RUN rm /etc/nginx/conf.d/default.conf
COPY deploy/production/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /src/WhaleClient/web/dist/ /usr/share/nginx/html/
