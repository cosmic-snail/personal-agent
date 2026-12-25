#!/usr/bin/env bash
set -euo pipefail

REMOTE_HOST="${1:?Usage: $0 <ubuntu-host-or-ip> [remote-dir]}"
REMOTE_DIR="${2:-\$HOME/projects/personalAgent}"

echo "==> Syncing personalAgent (LOCKED code) to ${REMOTE_HOST}:${REMOTE_DIR} ..."
ssh -o ConnectTimeout=20 "${REMOTE_HOST}" "mkdir -p ${REMOTE_DIR}"
rsync -az --delete -e "ssh -o ConnectTimeout=20" \
  --exclude 'node_modules' \
  --exclude 'dist' \
  --exclude '.env' \
  --exclude 'data' \
  --exclude 'workspace' \
  --exclude 'services/whisper/.venv' \
  --exclude '.git' \
  --exclude 'memory' \
  --exclude '.agents' \
  --exclude 'schedules.json' \
  ./ "${REMOTE_HOST}:projects/personalAgent/"

echo "==> Seeding missing EVOLVABLE files (preserving remote evolution) ..."
rsync -az --ignore-existing -e "ssh -o ConnectTimeout=20" \
  memory .agents schedules.json "${REMOTE_HOST}:projects/personalAgent/"

echo "==> Installing Node dependencies, running checks & building on Ubuntu ..."
ssh -o ConnectTimeout=20 "${REMOTE_HOST}" "set -e
export PATH=\"\$HOME/.local/bin:\$HOME/.local/node/bin:\$PATH\"
cd ${REMOTE_DIR}
npm install
npm run typecheck
npm test
npm run build
if [ -d .git ]; then
  git add -A -- . ':!memory' ':!.agents' ':!schedules.json'
  git -c user.name=deploy -c user.email=deploy@local commit -q -m 'chore(deploy): sync locked code' || true
fi
mkdir -p ~/.config/systemd/user
cp scripts/personal-agent.service ~/.config/systemd/user/personal-agent.service
cp scripts/whisper-svc.service ~/.config/systemd/user/whisper-svc.service
systemctl --user daemon-reload
echo '==> Node build & tests passed!'"
