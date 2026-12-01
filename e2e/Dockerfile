ARG PLAYWRIGHT_VERSION=v1.65.1
FROM mcr.microsoft.com/playwright:${PLAYWRIGHT_VERSION}-noble

# Never open or serve report inside container; host opens static report after run
ENV PLAYWRIGHT_HTML_OPEN=never

# Local Docker can mount host kubeconfig; kubectl enables TC-2258 rails expire.
USER root
RUN set -eux; \
  apt-get update -qq; \
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates; \
  arch="$(uname -m)"; \
  case "${arch}" in \
    x86_64) arch=amd64 ;; \
    aarch64|arm64) arch=arm64 ;; \
    *) echo "unsupported arch: ${arch}" >&2; exit 1 ;; \
  esac; \
  ver="$(curl -fsSL https://dl.k8s.io/release/stable.txt)"; \
  curl -fsSL -o /usr/local/bin/kubectl \
    "https://dl.k8s.io/release/${ver}/bin/linux/${arch}/kubectl"; \
  chmod +x /usr/local/bin/kubectl; \
  apt-get purge -y -qq curl; \
  apt-get autoremove -y -qq; \
  rm -rf /var/lib/apt/lists/*
USER pwuser

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY . .

ENTRYPOINT ["npx", "playwright", "test"]
