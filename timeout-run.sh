#!/bin/bash
# Throttled uploads in both modes against the production build on $1.
P=$1; L=$2
cd /tmp/claude-1000/-home-daniel-orca-workspaces-libby-drum/65085f17-9356-4977-a577-7da8f9a75ed9/scratchpad/timeout
( curl -s -b /tmp/claude-1000/-home-daniel-orca-workspaces-libby-drum/65085f17-9356-4977-a577-7da8f9a75ed9/scratchpad/cookies.txt -H "Origin: http://localhost:$P" -H "content-type: audio/wav" --limit-rate 100K \
   --data-binary @slow.wav -o $L-room.body \
   -w "room: HTTP %{http_code} after %{time_total}s, sent %{size_upload} of 40000000 bytes\n" \
   "http://localhost:$P/campaigns/4f5e6546-6698-4e33-b7f2-a8ead51d542a/ingest/recording?name=slow.wav&playedAt=2026-12-18T20:00:00.000Z&speakers=2"; echo "room: curl exit $?" ) > $L-room.txt 2>&1 &
( curl -s -b /tmp/claude-1000/-home-daniel-orca-workspaces-libby-drum/65085f17-9356-4977-a577-7da8f9a75ed9/scratchpad/cookies.txt -H "Origin: http://localhost:$P" --limit-rate 100K \
   --form-string userId=932881714778656952 -F audio=@slow.wav -o $L-tracks.body \
   -w "tracks: HTTP %{http_code} after %{time_total}s, sent %{size_upload} of ~40000300 bytes\n" \
   "http://localhost:$P/campaigns/4f5e6546-6698-4e33-b7f2-a8ead51d542a/ingest"; echo "tracks: curl exit $?" ) > $L-tracks.txt 2>&1 &
wait
cat $L-room.txt $L-tracks.txt
