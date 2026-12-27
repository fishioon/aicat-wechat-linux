ARG DEBIAN_RUNTIME_IMAGE=debian:bookworm-slim
ARG BUN_IMAGE=oven/bun:1-slim

FROM ${BUN_IMAGE} AS bun-bin

FROM ${DEBIAN_RUNTIME_IMAGE} AS sqlcipher
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl libssl-dev tcl
RUN set -eux; \
    curl -fsSL --retry 3 https://codeload.github.com/sqlcipher/sqlcipher/tar.gz/refs/tags/v4.21.0 -o sqlcipher.tar.gz; \
    echo "d5dbdde14020dcfaf30467b76481d3ea69abfd587197ada3faa56da85749895e  sqlcipher.tar.gz" | sha256sum -c -; \
    tar -xzf sqlcipher.tar.gz --strip-components=1; \
    ./configure --disable-tcl --with-tempstore=yes \
      CFLAGS="-O2 -DSQLITE_HAS_CODEC -DSQLITE_EXTRA_INIT=sqlcipher_extra_init -DSQLITE_EXTRA_SHUTDOWN=sqlcipher_extra_shutdown" \
      LDFLAGS="-lcrypto"; \
    make -j2 libsqlite3.so; \
    install -Dm755 libsqlite3.so /out/libsqlcipher.so

FROM ${DEBIAN_RUNTIME_IMAGE} AS novnc-assets
RUN apt-get update && \
    apt-get install -y --no-install-recommends novnc && \
    mkdir -p /out && cp -a /usr/share/novnc/. /out/

FROM ${DEBIAN_RUNTIME_IMAGE} AS runtime-base
ARG APT_DEBIAN_MIRROR=
ARG APT_DEBIAN_SECURITY_MIRROR=

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=zh_CN.UTF-8 \
    LC_ALL=zh_CN.UTF-8 \
    LIBGL_ALWAYS_SOFTWARE=1

RUN set -eux; \
    if [ -n "$APT_DEBIAN_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|http://deb.debian.org/debian|$APT_DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    if [ -n "$APT_DEBIAN_SECURITY_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|http://deb.debian.org/debian-security|$APT_DEBIAN_SECURITY_MIRROR|g; s|http://security.debian.org/debian-security|$APT_DEBIAN_SECURITY_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates dbus dpkg ffmpeg gosu locales \
      openbox tini x11vnc xclip xdotool xsettingsd xvfb \
      fonts-wqy-microhei fonts-noto-color-emoji \
      libatomic1 libnss3 libgbm1 libasound2 libpulse0 libxss1 libxdamage1 libxkbcommon-x11-0 \
      libxcb-icccm4 libxcb-image0 libxcb-keysyms1 libxcb-render-util0 libxcb-xkb1 libxcb-cursor0 \
      libgtk-3-0 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 \
      libxcomposite1 libxrandr2 libxfixes3 libxtst6 libxshmfence1 libdrm2 libssl3; \
    sed -i 's/# zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen; \
    locale-gen; \
    useradd -M -d /webox/state/home -u 1000 -s /bin/bash webox; \
    mkdir -p /webox/wechat /webox/bin /webox/state /webox/runtime /opt/wx; \
    chown -R webox:webox /webox; \
    apt-get clean; \
    rm -rf \
      /var/lib/apt/lists/* \
      /usr/share/doc/* \
      /usr/share/man/* \
      /usr/share/locale/*

COPY --from=novnc-assets /out/ /usr/share/novnc/
COPY --from=sqlcipher /build/LICENSE.md /usr/share/doc/sqlcipher/LICENSE.md
COPY --from=sqlcipher /out/libsqlcipher.so /usr/local/lib/libsqlcipher.so
COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun

RUN /usr/local/bin/bun -e 'const {dlopen}=require("bun:ffi");dlopen("/usr/local/lib/libsqlcipher.so",{sqlite3_key:{args:["ptr","ptr","i32"],returns:"i32"}})'

FROM runtime-base AS runtime

RUN --mount=type=bind,source=wechat,target=/tmp/wechat,ro \
    set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) deb="/tmp/wechat/WeChatLinux_x86_64.deb" ;; \
      arm64) deb="/tmp/wechat/WeChatLinux_arm64.deb" ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    if [ ! -f "$deb" ]; then \
      echo "missing bundled WeChat package: $deb" >&2; \
      exit 1; \
    fi; \
    dpkg-deb -x "$deb" /webox/wechat; \
    dpkg-deb -f "$deb" Version > /webox/wechat/.version; \
    test -x /webox/wechat/opt/wechat/wechat

COPY entrypoint.ts initialize.ts server.ts login.ts data.ts decode.ts media.ts wxgf.ts wxgf-native.ts key-init.ts wx-key.ts wx-db-proxy.ts wx-send.ts xsettingsd.conf /webox/bin/

VOLUME ["/webox/state"]
EXPOSE 8080

ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/bun", "run", "/webox/bin/entrypoint.ts"]
