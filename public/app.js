let ws, recorder, activeStreams = [], audioCtx, meterAnimId, wakeLock, isTesting, userStopped = false;
const btn = document.getElementById('toggleBtn');
const testBtn = document.getElementById('testMicBtn');
const log = document.getElementById('log');
const serverTypeEl = document.getElementById('serverType');
const mountGroup = document.getElementById('mountGroup');
const portHint = document.getElementById('portHint');
const audioSourceEl = document.getElementById('audioSource');
const refreshBtn = document.getElementById('refreshDevices');
const meterFill = document.getElementById('meterFill');
const dbLabel = document.getElementById('dbLabel');

serverTypeEl.onchange = () => {
  const isIcecast = serverTypeEl.value === 'icecast';
  mountGroup.style.display = isIcecast ? 'block' : 'none';
  portHint.textContent = isIcecast
    ? 'Enter your Icecast port number.'
    : 'Enter your standard listener port (script automatically uses Port + 1 for SHOUTcast).';
};

async function loadAudioDevices(requestPermission = false) {
  try {
    if (requestPermission) {
      const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
      temp.getTracks().forEach(t => t.stop());
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter(d => d.kind === 'audioinput');
    const prev = audioSourceEl.value;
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
    if ([...audioSourceEl.options].some(o => o.value === prev)) audioSourceEl.value = prev;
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
  stopLevelMeter();
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  const source = audioCtx.createMediaStreamSource(streamToMeasure);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);
  const dataArray = new Uint8Array(analyser.fftSize);

  function updateMeter() {
    analyser.getByteTimeDomainData(dataArray);
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) {
      const v = (dataArray[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / dataArray.length);
    const db = rms > 0.0001 ? 20 * Math.log10(rms) : -60;
    const pct = ((Math.max(-60, Math.min(0, db)) + 60) / 60) * 100;
    meterFill.style.width = `${pct.toFixed(1)}%`;
    dbLabel.textContent = db <= -59 ? '-∞ dB' : `${db.toFixed(1)} dB`;
    meterAnimId = requestAnimationFrame(updateMeter);
  }
  updateMeter();
}

function stopLevelMeter() {
  if (meterAnimId) cancelAnimationFrame(meterAnimId);
  meterAnimId = null;
  meterFill.style.width = '0%';
  dbLabel.textContent = '-∞ dB';
}

function getSupportedMimeType() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac'];
  return types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

async function getSelectedAudioStream() {
  const choice = audioSourceEl.value;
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

function stopAll(statusMsg) {
  userStopped = true;
  isTesting = false;
  testBtn.textContent = 'Test';
  stopLevelMeter();
  if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (_) {} }
  activeStreams.forEach(s => s.getTracks().forEach(t => t.stop()));
  activeStreams = [];
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  btn.textContent = 'Start Broadcasting';
  if (statusMsg) log.textContent = statusMsg;
}

testBtn.onclick = async () => {
  if (recorder && recorder.state === 'recording') return;
  if (isTesting) { stopAll('Status: Idle'); return; }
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

btn.onclick = async () => {
  userStopped = false;
  if (recorder && recorder.state === 'recording') { stopAll('Status: Stopped'); return; }
  if (isTesting) stopAll();
  try {
    const finalStream = await getSelectedAudioStream();
    await loadAudioDevices(false);
    startLevelMeter(finalStream);
    await requestWakeLock();

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';

    function startWebSocket(finalStream) {
      ws = new WebSocket(`${proto}//${location.host}`);
    };
    
      ws.onopen = () => {
        ws.send(JSON.stringify({
          pin: document.getElementById('pin').value,
          serverType: serverTypeEl.value,
          host: document.getElementById('host').value.trim(),
          port: document.getElementById('port').value.trim(),
          mount: document.getElementById('mount').value.trim(),
          password: document.getElementById('password').value
        }));
      
        const mimeType = getSupportedMimeType();
        recorder = new MediaRecorder(finalStream, mimeType ? { mimeType } : undefined);
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0 && ws.readyState === WebSocket.OPEN) ws.send(e.data);
        };
        recorder.start(500);
        btn.textContent = 'Stop Broadcasting';
        log.textContent = `Status: Streaming (${mimeType || 'default codec'})...`;
      };

      ws.onmessage = (e) => {
        const data = JSON.parse(e.data);
        log.textContent = data.error ? `Error: ${data.error}` : `Status: ${data.status}`;
      };
    
      ws.onclose = () => {
        if (!userStopped) {
          log.textContent = 'Status: Connection dropped — reconnecting in 2s...';
          setTimeout(() => { if (!userStopped) startWebSocket(finalStream); }, 2000);
        } else {
          stopAll();
        }
      };
//    };
    
  } catch (err) {
    stopAll(`Audio/Browser Error: ${err.message}`);
  }
};
