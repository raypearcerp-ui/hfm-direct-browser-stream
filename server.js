const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Password to protect your web DJ page from unauthorized broadcasts
const DJ_PIN = process.env.DJ_PIN || '1234';

app.use(express.static(path.join(__dirname, 'public')));

wss.on('connection', (ws) => {
  let ffmpeg = null;

  ws.on('message', (msg, isBinary) => {
    // First message is JSON config from the browser
    if (!isBinary) {
      try {
        const cfg = JSON.parse(msg.toString());
        if (cfg.pin !== DJ_PIN) {
          ws.send(JSON.stringify({ error: 'Invalid DJ PIN' }));
          ws.close();
          return;
        }

        // Format: icecast://source:PASSWORD@HOST:PORT/MOUNT
        const mount = cfg.mount.startsWith('/') ? cfg.mount : `/${cfg.mount}`;
        const icecastUrl = `icecast://source:${encodeURIComponent(cfg.password)}@${cfg.host}:${cfg.port}${mount}`;

        ffmpeg = spawn('ffmpeg', [
          '-i', 'pipe:0',
          '-vn',
          '-c:a', 'libmp3lame',
          '-b:a', '128k',
          '-ar', '44100',
          '-content_type', 'audio/mpeg',
          '-f', 'mp3',
          icecastUrl
        ]);

        ffmpeg.stderr.on('data', (data) => {
          const line = data.toString();
          if (line.includes('Error') || line.includes('401') || line.includes('Connection refused')) {
            ws.send(JSON.stringify({ error: line.trim() }));
          }
        });

        ffmpeg.on('close', () => {
          ws.send(JSON.stringify({ status: 'Stream disconnected' }));
        });

        ws.send(JSON.stringify({ status: 'Connected to Icecast!' }));
      } catch (e) {
        ws.send(JSON.stringify({ error: 'Bad config' }));
      }
      return;
    }

    // Binary messages are raw audio chunks from MediaRecorder
    if (ffmpeg && ffmpeg.stdin.writable) {
      ffmpeg.stdin.write(msg);
    }
  });

  ws.on('close', () => {
    if (ffmpeg) {
      ffmpeg.stdin.end();
      ffmpeg.kill('SIGINT');
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Bridge listening on port ${PORT}`));
