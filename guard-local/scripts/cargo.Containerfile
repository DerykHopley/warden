# The image scripts/cargo.sh runs cargo in: the pinned Rust image, plus musl-tools, whose musl-gcc builds the TLS
# library's C code (aws-lc-sys, under reqwest's rustls) for the static musl target. CI's runners
# install musl-tools too (fast-lane.yml's guard-local job, guard-local-release.yml's Linux builds).
FROM docker.io/library/rust:1.100.1-trixie

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends musl-tools \
 && rm -rf /var/lib/apt/lists/*
