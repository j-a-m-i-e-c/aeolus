FROM node:24.24.0-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --strict-allow-scripts
COPY . .
# Public demo flag, baked into the static bundle by Vite at build time. Defaults
# to false so normal builds are unchanged; the demo compose overlay sets it true.
ARG VITE_PUBLIC_DEMO=false
ENV VITE_PUBLIC_DEMO=$VITE_PUBLIC_DEMO
# Showcase build flag. Only enables the showcase's ?capture=1 recording mode;
# false for normal installs, set true by demo/compose/local-showcase.yml.
ARG VITE_SHOWCASE=false
ENV VITE_SHOWCASE=$VITE_SHOWCASE
# Public API/WebSocket origin, baked in at build time. Needed when the dashboard
# is served from a different origin than the default `http://<host>:3001` — e.g.
# behind a single Cloudflare Tunnel origin for the public demo, where the tunnel
# path-routes /api and /ws to the backend. Empty by default so normal LAN builds
# keep their existing same-host behaviour.
ARG VITE_API_URL=
ENV VITE_API_URL=$VITE_API_URL
ARG VITE_WS_URL=
ENV VITE_WS_URL=$VITE_WS_URL
RUN npm run build

FROM nginx/nginx-unprivileged:1.31.11-alpine-slim
# Refresh signed packages on the image's own Alpine branch. Keep the upstream
# Nginx version and restore the runtime user before copying application files.
USER root
RUN apk upgrade --no-cache && test "$(nginx -v 2>&1)" = "nginx version: nginx/$NGINX_VERSION"
USER 101
COPY --chown=101:0 --from=builder /app/dist /usr/share/nginx/html
COPY --chown=101:0 nginx.conf /etc/nginx/conf.d/default.conf
# Check the shipped config as the runtime user on each target architecture.
RUN test "$(id -u)" = 101 && nginx -t
EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
