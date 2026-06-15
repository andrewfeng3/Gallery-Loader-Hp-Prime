#!/bin/bash
# Double-click this in Finder (or run it) to launch the Gallery web loader.
cd "$(dirname "$0")"
PORT="${PORT:-4173}"
echo "Starting Gallery loader on http://localhost:$PORT ..."
( sleep 1; open "http://localhost:$PORT" ) &
exec node server.js
