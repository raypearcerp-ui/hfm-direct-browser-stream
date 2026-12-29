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

// Keep-alive ping for WebSockets
setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) client.ping();
  });
}, 20000);

// Health check to prevent Render 15-minute sleep while live
app.get('/health', (req, res) => res.status(200).send('ok'));
app.get('/status', (req, res) => res.json({ live: Boolean(activeFfmpeg), listeners: listeners.size }));

// Rolling buffer of recent MP3 chunks so PlayIt Live / BASS gets valid MP3 frames instantly
let recentChunks = [];
let recentBytes = 0;
const MAX_PREBUFFER = 32768; // 32 KB (~2 seconds at 128kbps)

// Valid 128kbps 44.1kHz stereo silent MP3 frame (417 bytes) for when offline
const SILENT_MP3_FRAME = Buffer.alloc(417);
SILENT_MP3_FRAME[0] = 0xff;
SILENT_MP3_FRAME[1] = 0xfb;
SILENT_MP3_FRAME[2] = 0x90;
SILENT_MP3_FRAME[3] = 0x00;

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

  // Immediately feed pre-buffered live MP3 audio (or silent MP3 frame) so BASS gets a valid handle
  if (recentChunks.length > 0) {
    for (const c of recentChunks) res.write(c);
  } else {
    res.write(SILENT_MP3_FRAME);
  }

  listeners.add(res);
  req.on('close', () => listeners.delete(res));
});

  // Flush headers immediately so desktop players like PlayIt Live don't stall waiting for first byte
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  listeners.add(res);
  req.on('close', () => listeners.delete(res));
});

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
          ws.close();
          return;
        }

        // Stop any previous stream if reconnecting
        if (activeFfmpeg) {
          try { activeFfmpeg.kill('SIGINT'); } catch (_) {}
        }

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

        // Fan out live MP3 chunks to all connected /stream listeners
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
          if (activeFfmpeg === ffmpeg) activeFfmpeg = null;
          ws.send(JSON.stringify({ status: 'Broadcast stopped' }));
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
      if (activeFfmpeg === ffmpeg) activeFfmpeg = null;
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Direct stream server listening on port ${PORT}`));
