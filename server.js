const express = require('express');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) client.ping();
  });
}, 20000);

const DJ_PIN = process.env.DJ_PIN || '1234';

app.get('/health', (req, res) => res.status(200).send('ok'));

app.use(express.static(path.join(__dirname, 'public')));

wss.on('connection', (ws) => {
  let ffmpeg = null;
  let shoutcastSocket = null;

  ws.on('message', (msg, isBinary) => {
    if (!isBinary) {
      try {
        const cfg = JSON.parse(msg.toString());
        if (cfg.pin !== DJ_PIN) {
          ws.send(JSON.stringify({ error: 'Invalid DJ PIN' }));
          ws.close();
          return;
        }

        const baseArgs = [
          '-i', 'pipe:0',
          '-vn',
          '-c:a', 'libmp3lame',
          '-b:a', '128k',
          '-ar', '44100',
          '-f', 'mp3'
        ];

        if (cfg.serverType === 'shoutcast') {
          // SHOUTcast source port is always Listener Port + 1
          const sourcePort = parseInt(cfg.port, 10) + 1;
          shoutcastSocket = net.connect(sourcePort, cfg.host, () => {
            // SHOUTcast v1/v2 source handshake: password + CRLF, then ICY headers
            shoutcastSocket.write(
              `${cfg.password}\r\n` +
              `icy-name:Live Web DJ\r\n` +
              `icy-genre:Various\r\n` +
              `icy-pub:1\r\n` +
              `icy-br:128\r\n` +
              `content-type:audio/mpeg\r\n\r\n`
            );

            ffmpeg = spawn('ffmpeg', [...baseArgs, 'pipe:1']);
            ffmpeg.stdout.pipe(shoutcastSocket);

            ws.send(JSON.stringify({ status: `Connected to SHOUTcast (port ${sourcePort})!` }));
          });

          shoutcastSocket.on('data', (chunk) => {
            const text = chunk.toString();
            if (text.includes('invalid password')) {
              ws.send(JSON.stringify({ error: 'Invalid SHOUTcast password' }));
              ws.close();
            }
          });

          shoutcastSocket.on('error', (err) => {
            ws.send(JSON.stringify({ error: `SHOUTcast error: ${err.message}` }));
          });

          shoutcastSocket.on('close', () => {
            ws.send(JSON.stringify({ status: 'SHOUTcast disconnected' }));
          });

        } else {
          // Standard Icecast mode
          const mount = cfg.mount.startsWith('/') ? cfg.mount : `/${cfg.mount}`;
          const icecastUrl = `icecast://source:${encodeURIComponent(cfg.password)}@${cfg.host}:${cfg.port}${mount}`;

          ffmpeg = spawn('ffmpeg', [
            ...baseArgs,
            '-content_type', 'audio/mpeg',
            icecastUrl
          ]);

          ws.send(JSON.stringify({ status: 'Connected to Icecast!' }));
        }

        if (ffmpeg) {
          ffmpeg.stderr.on('data', (data) => {
            const line = data.toString();
            if (line.includes('Error') || line.includes('401') || line.includes('Connection refused')) {
              ws.send(JSON.stringify({ error: line.trim() }));
            }
          });
        }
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
    }
    if (shoutcastSocket) {
      shoutcastSocket.destroy();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Bridge listening on port ${PORT}`));
