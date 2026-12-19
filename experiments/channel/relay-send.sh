#!/bin/sh
# usage: relay-send.sh MESSAGE [timeout_sec]
# inbox.jsonl にメッセージを追記し、outbox に新しい返信が来るまで待って表示する
R=$(cd "$(dirname "$0")/../../workspace/.relay" && pwd)
before=$(ls "$R/outbox" | grep -c '\.json$')
t0=$(date +%s%N)
jq -nc --arg c "$1" '{content:$c}' >> "$R/inbox.jsonl"
limit=$(( ${2:-60} * 10 ))
i=0
while [ "$(ls "$R/outbox" | grep -c '\.json$')" -le "$before" ] && [ $i -lt $limit ]; do sleep 0.1; i=$((i+1)); done
echo "elapsed_ms=$(( ($(date +%s%N) - t0) / 1000000 ))"
ls "$R/outbox" | grep '\.json$' | sort | tail -n +$((before+1)) | while read f; do cat "$R/outbox/$f"; done
