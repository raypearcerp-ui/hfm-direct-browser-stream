const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const DJ_PIN = process.env.DJ_PIN || '1234';
const listeners = new Set();
let activeFfmpeg = null;
let activeSessionId = null;
let streamStartedAt = null;

let recentChunks = [];
let recentBytes = 0;
const MAX_PREBUFFER = 32768;

const SILENT_MP3_FRAME = Buffer.alloc(417);
SILENT_MP3_FRAME[0] = 0xff;
SILENT_MP3_FRAME[1] = 0xfb;
SILENT_MP3_FRAME[2] = 0x90;
SILENT_MP3_FRAME[3] = 0x00;

setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) client.ping();
  });
}, 20000);

app.get('/health', (req, res) => res.status(200).send('ok'));

app.get('/status', (req, res) => res.json({
  live: Boolean(activeFfmpeg),
  listeners: listeners.size,
  startedAt: streamStartedAt
}));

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

  ws.on('message', (msg, isBinary) => {
    if (!isBinary) {
      try {
        const cfg = JSON.parse(msg.toString());
        if (cfg.pin !== DJ_PIN) {
          ws.send(JSON.stringify({ error: 'Invalid DJ PIN' }));
          ws.close(4001, 'Invalid PIN');
          return;
        }

        // Block any different DJ session if a broadcast is already active
        if (activeFfmpeg && activeSessionId && cfg.sessionId !== activeSessionId) {
          ws.send(JSON.stringify({ error: 'Stream is already in use by another DJ!' }));
          ws.close(4002, 'Stream in use');
          return;
        }

        if (activeFfmpeg) {
          try { activeFfmpeg.kill('SIGINT'); } catch (_) {}
        }

        activeSessionId = cfg.sessionId || 'default-session';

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

        ffmpeg.stdout.on('data', (chunk) => {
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
        });

        ffmpeg.on('close', () => {
          if (activeFfmpeg === ffmpeg) {
            activeFfmpeg = null;
            activeSessionId = null;
            streamStartedAt = null;
            recentChunks = [];
            recentBytes = 0;
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ status: 'Broadcast stopped' }));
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
      ffmpeg.stdin.end();
      ffmpeg.kill('SIGINT');
      if (activeFfmpeg === ffmpeg) {
        activeFfmpeg = null;
        activeSessionId = null;
        streamStartedAt = null;
        recentChunks = [];
        recentBytes = 0;
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Direct stream server listening on port ${PORT}`));
