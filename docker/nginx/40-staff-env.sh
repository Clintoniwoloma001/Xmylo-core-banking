#!/bin/sh
# Writes the staff console's runtime configuration from the container environment.
set -eu
envsubst < /usr/share/nginx/html/assets/env.template.js > /usr/share/nginx/html/assets/env.js
