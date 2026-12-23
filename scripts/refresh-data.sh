#!/usr/bin/env bash
# One-command data refresh for a new CBSA amendment or the next annual tariff.
#   scripts/refresh-data.sh                     # rebuild from the files already in data/raw (2027)
#   scripts/refresh-data.sh 2027 --download     # re-download the official 2027 files, rebuild, verify
#   scripts/refresh-data.sh 2028 --download     # switch to the 2028 tariff when CBSA publishes it
set -euo pipefail
cd "$(dirname "$0")/.."
YEAR=2027
DL=""
for arg in "$@"; do
  if [[ "$arg" == "--download" ]]; then DL="--download"; else YEAR="$arg"; fi
done
python3 scripts/build_data.py --year "$YEAR" $DL
if [[ "$YEAR" == "2027" && -d data/raw/chapters ]]; then
  python3 scripts/verify_against_cbsa.py
else
  echo "Skipping HTML cross-check (chapter HTML pages are saved only for 2027)."
fi
