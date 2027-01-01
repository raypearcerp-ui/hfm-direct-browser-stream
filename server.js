const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const DJ_PIN = process.env.DJ_PIN || '1234';
const GRACE_PERIOD_MS = 30000; // 30 seconds before giving up on a dropped input

const listeners = new Set();
let activeFfmpeg = null;
let activeSessionId = null;
let streamStartedAt = null;
let lastAudioAt = 0;
let graceTimeout = null;

let recentChunks = [];
let recentBytes = 0;
const MAX_PREBUFFER = 32768;

// Valid 128kbps 44.1kHz stereo silent MP3 frame (417 bytes = ~26.12ms of audio)
const SILENT_MP3_FRAME = Buffer.alloc(417);
SILENT_MP3_FRAME[0] = 0xff;
SILENT_MP3_FRAME[1] = 0xfb;
SILENT_MP3_FRAME[2] = 0x90;
SILENT_MP3_FRAME[3] = 0x00;

function broadcastMp3Chunk(chunk) {
  recentChunks.push(chunk);
  recentBytes += chunk.length;
  while (recentBytes > MAX_PREBUFFER && recentChunks.length > 1) {
    recentBytes -= recentChunks.shift().length;
  }
  for (const res of listeners) {
    if (!res.writableEnded) {
      res.write(chunk);
    }
  }
}

function endStreamCompletely() {
  clearTimeout(graceTimeout);
  graceTimeout = null;
  activeFfmpeg = null;
  activeSessionId = null;
  streamStartedAt = null;
  recentChunks = [];
  recentBytes = 0;
  // Close listener connections so PlayIt Live knows the show truly ended and moves on
  for (const res of listeners) {
    if (!res.writableEnded) res.end();
  }
  listeners.clear();
}

// Feed continuous silent MP3 frames only if live audio pauses for >1.5s (true dropout)
setInterval(() => {
  if (!activeSessionId) return;
  if (Date.now() - lastAudioAt > 1500) {
    const silenceBurst = Buffer.concat(Array(10).fill(SILENT_MP3_FRAME));
    broadcastMp3Chunk(silenceBurst);
  }
}, 250);

setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) client.ping();
  });
}, 20000);

app.get('/health', (req, res) => res.status(200).send('ok'));

app.get('/status', (req, res) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.json({
    live: Boolean(activeFfmpeg || activeSessionId),
    listeners: listeners.size,
    startedAt: streamStartedAt
  });
});

app.get(['/stream.mp3', '/stream'], (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'icy-name': 'Live Web DJ',
    'icy-genre': 'Live',
    'icy-pub': '0',
    'icy-br': '128',
    'icy-sr': '44100',
    'icy-metaint': '0',
    'Access-Control-Allow-Origin': '*'
  });

  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  if (recentChunks.length > 0) {
    for (const c of recentChunks) res.write(c);
  } else {
    res.write(SILENT_MP3_FRAME);
  }

  listeners.add(res);
  req.on('close', () => listeners.delete(res));
});

app.use(express.static(path.join(__dirname, 'public')));

wss.on('connection', (ws) => {
  let ffmpeg = null;
  let thisSessionId = null;

  ws.on('message', (msg, isBinary) => {
    if (!isBinary) {
      try {
        const cfg = JSON.parse(msg.toString());

        // Clean explicit stop sent when DJ clicks "Stop Broadcasting"
        if (cfg.action === 'stop' && cfg.sessionId === activeSessionId) {
          if (ffmpeg) {
            try { ffmpeg.stdin.end(); ffmpeg.kill('SIGINT'); } catch (_) {}
          }
          endStreamCompletely();
          return;
        }

        if (cfg.pin !== DJ_PIN) {
          ws.send(JSON.stringify({ error: 'Invalid DJ PIN' }));
          ws.close(4001, 'Invalid PIN');
          return;
        }

        // Block any different DJ session if a broadcast (or its 30s grace period) is active
        if (activeSessionId && cfg.sessionId !== activeSessionId) {
          ws.send(JSON.stringify({ error: 'Stream is already in use by another DJ!' }));
          ws.close(4002, 'Stream in use');
          return;
        }

        // DJ reconnected within the 30-second grace period — cancel shutdown!
        if (graceTimeout) {
          clearTimeout(graceTimeout);
          graceTimeout = null;
        }

        if (activeFfmpeg) {
          try { activeFfmpeg.kill('SIGINT'); } catch (_) {}
        }

        thisSessionId = cfg.sessionId || 'default-session';
        activeSessionId = thisSessionId;

        ffmpeg = spawn('ffmpeg', [
          '-i', 'pipe:0',
          '-vn',
          '-c:a', 'libmp3lame',
          '-b:a', '128k',
          '-ar', '44100',
          '-f', 'mp3',
          'pipe:1'
        ]);

        activeFfmpeg = ffmpeg;
        if (!streamStartedAt) streamStartedAt = Date.now();
        lastAudioAt = Date.now();

        ffmpeg.stdout.on('data', (chunk) => {
          lastAudioAt = Date.now();
          broadcastMp3Chunk(chunk);
        });

        ffmpeg.on('close', () => {
          if (activeFfmpeg === ffmpeg) {
            activeFfmpeg = null;
            // Start 30-second grace timer if session wasn't explicitly stopped
            if (activeSessionId && !graceTimeout) {
              graceTimeout = setTimeout(() => endStreamCompletely(), GRACE_PERIOD_MS);
            }
          }
        });

        ws.send(JSON.stringify({ status: `Live! Listeners connected: ${listeners.size}` }));
      } catch (e) {
        ws.send(JSON.stringify({ error: 'Bad config' }));
      }
      return;
    }

    if (ffmpeg && ffmpeg.stdin.writable) {
      ffmpeg.stdin.write(msg);
    }
  });

  ws.on('close', () => {
    if (ffmpeg) {
      try { ffmpeg.stdin.end(); ffmpeg.kill('SIGINT'); } catch (_) {}
    }
    // Only trigger the 30s grace timer if no newer ffmpeg process has already taken over
    if (thisSessionId && thisSessionId === activeSessionId && !activeFfmpeg && !graceTimeout) {
      graceTimeout = setTimeout(() => endStreamCompletely(), GRACE_PERIOD_MS);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Direct stream server listening on port ${PORT}`));
