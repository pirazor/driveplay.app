# Debian-slim (glibc) so the standalone yt-dlp binary runs. Node 22+ doubles as
# the JavaScript runtime yt-dlp needs to solve YouTube's challenges
# (`--js-runtimes node`).
FROM node:22-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates wget \
  && wget -q -O /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
  && chmod +x /usr/local/bin/yt-dlp \
  # PO-token provider plugin (talks to the bgutil provider at YT_POT_BASE_URL).
  && mkdir -p /etc/yt-dlp/plugins \
  && wget -q -O /etc/yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip \
     https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/latest/download/bgutil-ytdlp-pot-provider.zip \
  && apt-get purge -y wget && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*

# Install dependencies first (better layer caching)
COPY package.json ./
RUN npm install --omit=dev

# App source
COPY src ./src

ENV PORT=8787
EXPOSE 8787

CMD ["node", "src/index.js"]
