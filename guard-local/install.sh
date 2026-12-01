#!/bin/sh
# Guard Local's installer, as Warden serves it at /api/guard-local/install.sh with the two values below written in.
WARDEN_URL='@WARDEN_URL@'
RELEASE_TAG='@RELEASE_TAG@'
echo "This Warden's Guard Local installer isn't built yet" >&2; exit 1
