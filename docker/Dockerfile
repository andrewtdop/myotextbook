# ---- build stage: compile CSS (needs dev dependencies) ----
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:css && npm prune --omit=dev

# ---- runtime stage ----
FROM node:24-slim

# qpdf + poppler (pdfinfo/pdftotext/pdftoppm) + ImageMagick and librsvg (WebP/SVG -> PNG), then
# pandoc 3 (Debian ships 2.x, which lacks proper figures) and tectonic
RUN apt-get update && apt-get install -y --no-install-recommends \
    qpdf poppler-utils imagemagick librsvg2-bin curl ca-certificates \
    && curl -fsSL -o /tmp/pandoc.deb https://github.com/jgm/pandoc/releases/download/3.7.0.2/pandoc-3.7.0.2-1-amd64.deb \
    && dpkg -i /tmp/pandoc.deb && rm /tmp/pandoc.deb \
    && curl -L https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.15.0/tectonic-0.15.0-x86_64-unknown-linux-gnu.tar.gz \
      | tar -xz -C /usr/local/bin --strip-components=1 tectonic-0.15.0-x86_64-unknown-linux-gnu/tectonic \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/data && chown node:node /app/data

ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node", "server.js"]
