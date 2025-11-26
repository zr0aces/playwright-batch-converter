# Dockerfile — Playwright image with TH Sarabun New + Noto fonts installed
# - Downloads google/fonts repo zip and extracts ofl/sarabun (official Sarabun family)
# - Attempts to extract noto fonts from repo; if not present, installs fonts-noto via apt
# - Installs Playwright browsers that match package.json via `npx playwright install --with-deps`
#
# Place package.json and batch_convert.js next to this Dockerfile, then:
#   docker build -t my-playwright-sarabun:latest .
#   docker run --rm --shm-size=1g -v "$(pwd)/pages":/work/pages:ro -v "$(pwd)/pdfs":/work/pdfs my-playwright-sarabun:latest --in /work/pages --out /work/pdfs
#
ARG NODE_IMAGE=node:20-bullseye
FROM ${NODE_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive
# Make Playwright browsers live in a stable location
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Install system packages we need for fonts + Playwright
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
  wget unzip fontconfig ca-certificates \
  # packages useful for Playwright install & runtime
  libatk1.0-0 libatk-bridge2.0-0 libc6 libdrm2 libgbm1 libgtk-3-0 \
  libnspr4 libnss3 libx11-6 libx11-xcb1 libxcomposite1 libxdamage1 libxrandr2 \
  libasound2 libpangocairo-1.0-0 libxss1 libxcb1 libxshmfence1 libxkbcommon0 \
  && rm -rf /var/lib/apt/lists/*

# Download Google Fonts repo ZIP and extract Sarabun + attempt Noto
RUN set -eux; \
  TEMP_DIR="$(mktemp -d)"; \
  cd "$TEMP_DIR"; \
  echo "Downloading Google Fonts repository (zip)..."; \
  wget -q -O google-fonts.zip "https://github.com/google/fonts/archive/refs/heads/main.zip"; \
  unzip -q google-fonts.zip; \
  # repo unzips to google-fonts-main/
  REPO_DIR="$TEMP_DIR/google-fonts-main"; \
  # Create fonts target dirs
  mkdir -p /usr/local/share/fonts/truetype/sarabun; \
  mkdir -p /usr/local/share/fonts/truetype/noto; \
  # Copy Sarabun TTFs if present
  if [ -d "$REPO_DIR/ofl/sarabun" ]; then \
  echo "Installing Sarabun fonts from Google Fonts repo..."; \
  find "$REPO_DIR/ofl/sarabun" -type f -iname "*.ttf" -exec cp {} /usr/local/share/fonts/truetype/sarabun/ \; ; \
  else \
  echo "Sarabun not found in repo; aborting Sarabun copy"; \
  fi; \
  # Try to copy Noto Sans / Noto families (various paths); copy any TTFs we find
  if [ -d "$REPO_DIR/ofl/notosans" ]; then \
  find "$REPO_DIR/ofl/notosans" -type f -iname "*.ttf" -exec cp {} /usr/local/share/fonts/truetype/noto/ \; ; \
  else \
  # try other common locations inside repo for noto families (best-effort)
  find "$REPO_DIR" -type d \( -iname "*noto*" -o -iname "notosans*" \) -maxdepth 3 -print0 | while IFS= read -r -d '' d; do \
  find "$d" -type f -iname "*.ttf" -exec cp {} /usr/local/share/fonts/truetype/noto/ \; || true; \
  done; \
  fi; \
  # Clean up temporary files
  rm -rf "$TEMP_DIR"; \
  # If we didn't copy any noto fonts, install fonts-noto package as fallback
  if [ "$(ls -A /usr/local/share/fonts/truetype/noto 2>/dev/null || true)" = "" ]; then \
  echo "No Noto fonts found in repo — installing Debian fonts-noto package as fallback..."; \
  apt-get update && apt-get install -y --no-install-recommends fonts-noto && rm -rf /var/lib/apt/lists/*; \
  fi; \
  # Fix permissions
  chmod -R a+r /usr/local/share/fonts/truetype || true; \
  fc-cache -f -v || true

# Copy package files and install node deps (Playwright will be installed by package.json)
COPY package.json package-lock.json* ./
# install dependencies
RUN if [ -f package-lock.json ]; then \
  npm ci --no-audit --no-fund --unsafe-perm=true; \
  else \
  npm install --no-audit --no-fund --unsafe-perm=true; \
  fi

# Install Playwright browsers + system deps that match the installed Playwright package
RUN npx playwright install --with-deps

# Copy the conversion script(s)
COPY batch_convert.js /app/batch_convert.js
RUN chmod 644 /app/batch_convert.js

# Use existing www-data user and group
# Ensure directories exist and are owned by www-data for writing
RUN mkdir -p /ms-playwright /work /var/www \
  && chown -R www-data:www-data /ms-playwright /app /usr/local/share/fonts/truetype /work /var/www \
  && chmod 0775 /work

USER www-data
WORKDIR /var/www


# Default entrypoint - pass whatever args you like when running the container
ENTRYPOINT ["node", "/app/batch_convert.js"]
CMD ["--help"]

