# syntax=docker/dockerfile:1
# check=skip=FromPlatformFlagConstDisallowed
ARG GUEST_IMAGE=ghcr.io/u1f992/vivliostyle-slim:v11.6.0-0@sha256:ab6106bddbf858cff7d3188c8ce2caaf686e2328324317d9759c66065a600dba

FROM --platform=linux/arm64 ${GUEST_IMAGE} AS guest

FROM debian:trixie-slim AS builder
RUN apt-get update \
 && apt-get install --yes --no-install-recommends e2fsprogs \
 && rm --recursive --force /var/lib/apt/lists/*
ARG GUEST_IMAGE
ARG SOURCE_DATE_EPOCH=0
ARG FS_UUID=6b77726f-6f74-4000-8000-7669766c696f
COPY rootfs/ /overlay/
RUN --mount=type=bind,from=guest,target=/guest,rw <<'EOF'
set -eu
cp --recursive --no-preserve=all /overlay/. /guest/
chmod 755 /guest/usr/local/sbin/kw-init
printf '%s\n' "$GUEST_IMAGE" > /guest/usr/lib/kw-image
(cd /overlay && find . -mindepth 1 -printf '/guest/%P\0') \
  | xargs --null touch --no-dereference --date="@$SOURCE_DATE_EPOCH" /guest/usr/lib/kw-image

mkdir /out
kib=$(du --summarize --block-size=1024 --one-file-system /guest | cut --fields=1)
inodes=$(find /guest -xdev | wc --lines)
E2FSPROGS_FAKE_TIME=$SOURCE_DATE_EPOCH mke2fs -q -F -t ext4 -b 4096 -m 0 \
  -O ^has_journal -N $((inodes + inodes / 10 + 1024)) \
  -L kwroot -U "$FS_UUID" -E "hash_seed=$FS_UUID,root_owner=0:0" \
  -d /guest /out/vivliostyle.ext4 "$((kib + kib / 4 + 65536))k"
E2FSPROGS_FAKE_TIME=$SOURCE_DATE_EPOCH resize2fs -M /out/vivliostyle.ext4
e2fsck -f -n /out/vivliostyle.ext4
sha256sum /out/vivliostyle.ext4
EOF

FROM scratch
COPY --from=builder /out/vivliostyle.ext4 /
