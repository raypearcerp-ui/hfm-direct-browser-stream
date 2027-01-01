let ws, recorder, activeStreams = [], audioCtx, meterAnimId, wakeLock, keepAliveTimer;
let broadcastStartTime = null, timerInterval = null, userStopped = false, isTesting = false;
let currentStatus = 'Idle';
const sessionId = Math.random().toString(36).slice(2) + Date.now().toString(36);

const btn = document.getElementById('toggleBtn');
const testBtn = document.getElementById('testMicBtn');
const log = document.getElementById('log');
const audioSourceEl = document.getElementById('audioSource');
const refreshBtn = document.getElementById('refreshDevices');
const streamLink = document.getElementById('streamLink');
const pinInput = document.getElementById('pin');

pinInput.value = localStorage.getItem('webdj_pin') || '';
streamLink.href = `${location.origin}/stream`;
streamLink.textContent = `${location.origin}/stream`;

audioSourceEl.onchange = () => {
  localStorage.setItem('webdj_audio_source', audioSourceEl.value);
};

async function loadAudioDevices(requestPermission = false) {
  try {
    if (requestPermission) {
      const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
      temp.getTracks().forEach(t => t.stop());
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter(d => d.kind === 'audioinput');
    const savedSource = localStorage.getItem('webdj_audio_source') || audioSourceEl.value;

    audioSourceEl.innerHTML = '<option value="default">Default Microphone</option>';

    inputs.forEach((d, i) => {
      if (d.deviceId === 'default') return;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Microphone / Input ${i + 1}`;
      audioSourceEl.appendChild(opt);
    });

    if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) {
      audioSourceEl.insertAdjacentHTML('beforeend',
        '<option value="tab-only">Browser Tab / System Audio Only (Desktop)</option>' +
        '<option value="tab-plus-mic">Browser Tab + Default Mic Mixed (Desktop)</option>'
      );
    }

    if ([...audioSourceEl.options].some(o => o.value === savedSource)) {
      audioSourceEl.value = savedSource;
    }
  } catch (err) {
    log.textContent = `Device list error: ${err.message}`;
  }
}

refreshBtn.onclick = () => loadAudioDevices(true);
if (navigator.mediaDevices) {
  loadAudioDevices(false);
  navigator.mediaDevices.ondevicechange = () => loadAudioDevices(false);
}

function startLevelMeter(streamToMeasure) {
  if (meterAnimId) cancelAnimationFrame(meterAnimId);
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  audioCtx.createMediaStreamSource(streamToMeasure).connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  function draw() {
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
    const db = Math.sqrt(sum / data.length) > 0.0001 ? 20 * Math.log10(Math.sqrt(sum / data.length)) : -60;
    document.getElementById('meterFill').style.width = `${(((Math.max(-60, Math.min(0, db)) + 60) / 60) * 100).toFixed(1)}%`;
    document.getElementById('dbLabel').textContent = db <= -59 ? '-∞ dB' : `${db.toFixed(1)} dB`;
    meterAnimId = requestAnimationFrame(draw);
  }
  draw();
}

function getSupportedMimeType() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac'];
  return types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

async function getSelectedAudioStream() {
  const choice = audioSourceEl.value;
  localStorage.setItem('webdj_audio_source', choice);
  const clean = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

  if (choice === 'tab-only' || choice === 'tab-plus-mic') {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: clean });
    activeStreams.push(displayStream);
    const sysTracks = displayStream.getAudioTracks();
    if (!sysTracks.length) throw new Error('No audio shared. Tick "Share tab audio" in the popup.');
    if (choice === 'tab-only') return new MediaStream(sysTracks);

    const micStream = await navigator.mediaDevices.getUserMedia({ audio: clean });
    activeStreams.push(micStream);
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const dest = audioCtx.createMediaStreamDestination();
    audioCtx.createMediaStreamSource(new MediaStream(sysTracks)).connect(dest);
    audioCtx.createMediaStreamSource(micStream).connect(dest);
    return dest.stream;
  }

  const constraints = choice === 'default'
    ? { audio: clean }
    : { audio: { ...clean, deviceId: { exact: choice } } };
  const micStream = await navigator.mediaDevices.getUserMedia(constraints);
  activeStreams.push(micStream);
  return micStream;
}

async function requestWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${hrs}:${mins}:${secs}`;
}

async function refreshStatusLog() {
  try {
    const res = await fetch(`/status?t=${Date.now()}`, { cache: 'no-store' });
    const data = await res.json();
    const suffix = data.live ? ` — Listeners connected: ${data.listeners}` : '';
    log.textContent = `Status: ${currentStatus}${suffix}`;
  } catch (_) {
    log.textContent = `Status: ${currentStatus}`;
  }
}

function stopAll(statusMsg) {
  userStopped = true;
  isTesting = false;
  if (testBtn) testBtn.textContent = 'Test';
  clearInterval(keepAliveTimer);
  clearInterval(timerInterval);
  broadcastStartTime = null;
  const timerEl = document.getElementById('broadcastTimer');
  if (timerEl) timerEl.textContent = 'On-Air Time: 00:00:00';

  if (meterAnimId) { cancelAnimationFrame(meterAnimId); meterAnimId = null; }
  document.getElementById('meterFill').style.width = '0%';
  document.getElementById('dbLabel').textContent = '-∞ dB';

  if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (_) {} }
  activeStreams.forEach(s => s.getTracks().forEach(t => t.stop()));
  activeStreams = [];
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  btn.textContent = 'Start Broadcasting';
  if (statusMsg) {
    currentStatus = statusMsg.replace(/^Status:\s*/i, '');
    log.textContent = `Status: ${currentStatus}`;
  }
}

if (testBtn) {
  testBtn.onclick = async () => {
    if (!userStopped && recorder && recorder.state === 'recording') return;
    if (isTesting) {
      stopAll('Status: Idle');
      return;
    }
    try {
      const testStream = await getSelectedAudioStream();
      await loadAudioDevices(false);
      startLevelMeter(testStream);
      isTesting = true;
      testBtn.textContent = 'Stop Test';
      log.textContent = 'Status: Testing audio levels (not live)...';
    } catch (err) {
      stopAll(`Audio Test Error: ${err.message}`);
    }
  };
}

function startWebSocket(finalStream) {
  if (userStopped) return;
  if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (_) {} }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    localStorage.setItem('webdj_pin', pinInput.value);

    clearInterval(keepAliveTimer);
    keepAliveTimer = setInterval(() => fetch('/health').catch(() => {}), 5 * 60 * 1000);

    if (!broadcastStartTime) broadcastStartTime = Date.now();
    clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      const timerEl = document.getElementById('broadcastTimer');
      if (timerEl) timerEl.textContent = `On-Air Time: ${formatDuration(Date.now() - broadcastStartTime)}`;
    }, 1000);

    ws.send(JSON.stringify({ pin: pinInput.value, sessionId }));

    const mimeType = getSupportedMimeType();
    recorder = new MediaRecorder(finalStream, mimeType ? { mimeType } : undefined);
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0 && ws.readyState === WebSocket.OPEN) ws.send(e.data);
    };
    recorder.start(500);
    btn.textContent = 'Stop Broadcasting';
    log.textContent = `Status: Live (${mimeType || 'default codec'})...`;
  };

  ws.onmessage = (e) => {
  const data = JSON.parse(e.data);
  if (data.error) {
    log.textContent = `Error: ${data.error}`;
  } else {
    currentStatus = data.status.replace(/\s*Listeners connected:\s*\d+/i, '').trim();
    refreshStatusLog();
  }
};

  ws.onclose = (e) => {
    // Do not retry if rejected for wrong PIN (4001) or stream already in use (4002)
    if (e.code === 4001 || e.code === 4002) {
      stopAll();
      return;
    }
    if (!userStopped) {
      log.textContent = 'Status: Connection dropped — reconnecting in 2s...';
      setTimeout(() => startWebSocket(finalStream), 2000);
    }
  };
}

btn.onclick = async () => {
  if (!userStopped && ((recorder && recorder.state === 'recording') || (ws && ws.readyState !== WebSocket.CLOSED))) {
    stopAll('Status: Stopped');
    return;
  }
  if (isTesting) stopAll();
  userStopped = false;
  try {
    const finalStream = await getSelectedAudioStream();
    await loadAudioDevices(false);
    startLevelMeter(finalStream);
    await requestWakeLock();
    startWebSocket(finalStream);
  } catch (err) {
    stopAll(`Audio/Browser Error: ${err.message}`);
  }
};

setInterval(refreshStatusLog, 5000);
