#!/usr/bin/env bash
# Cài hoặc cập nhật bản demo. Chạy trong thư mục RIÊNG (ví dụ /var/www/giaidau-demo), không phải thư mục của bản thật.
set -Eeuo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

for file in .env .env.local .env.production .env.production.local; do
  [[ ! -e "$file" ]] || { echo "Có $file: đây là thư mục của bản thật hoặc chứa secret. Demo phải nằm ở thư mục riêng, không có .env." >&2; exit 1; }
done

if pm2 describe uscc-giaidau-demo >/dev/null 2>&1; then pm2 stop uscc-giaidau-demo; fi
npm ci --include=dev
npx --no-install prisma generate
npm run demo:build
pm2 startOrReload scripts/demo/ecosystem.config.js --update-env

for _ in {1..30}; do
  if curl --fail --silent --max-time 3 http://127.0.0.1:3006/demo/login >/dev/null; then
    pm2 save
    echo "Demo đã chạy: http://127.0.0.1:3006/demo"
    exit 0
  fi
  sleep 2
done
echo "Demo chưa sẵn sàng. Xem: pm2 logs uscc-giaidau-demo --lines 100" >&2
exit 1
