const $ = id => document.getElementById(id);
const camera = $('camera');
const player = $('player');
const hold = $('hold');
const limit = 15;
const minimum = 0.15;
const segments = [];
let stream;
let state = 'idle';
let capture;
let heldPointer;
let heldKey;
let playing;
let captureTimer;
let permissionPending = false;
let publishingMode = false;
let locked = false;

const mp4 = 'video/mp4;codecs=avc1.42001f';
function recordingFormat(stream) {
  if (stream.getAudioTracks().length && MediaRecorder.isTypeSupported?.(mp4 + ',mp4a.40.2')) {
    return { stream, mimeType: mp4 + ',mp4a.40.2' };
  }
  if (MediaRecorder.isTypeSupported?.(mp4)) {
    return { stream: new MediaStream(stream.getVideoTracks()), mimeType: mp4 };
  }
  if (publishingMode) throw new Error('For publishing, open this preview in Chrome with H.264 MP4 recording support.');
  return { stream };
}

export function enablePublishing() { publishingMode = true; }
export function setDraftLocked(value) { locked = value; sync(); }
export function getDraft() {
  if (busy() || !segments.length) return null;
  return {
    segments: segments.map(({ blob, start, end }) => ({
      blob, startMs: Math.round(start * 1000), endMs: Math.round(end * 1000),
    })),
    crop: { zoom: Number($('zoom').value), x: Number($('pan-x').value), y: Number($('pan-y').value) },
  };
}
export function leaveStudio() { cameraOff(); stopPreview(false); }

const used = () => segments.reduce((total, segment) => total + segment.duration, 0);
const busy = () => state !== 'idle';
const available = () => stream?.getVideoTracks().some(track => track.readyState === 'live');
const status = text => { $('status').textContent = text; };

function sync() {
  const live = available();
  const review = Boolean(playing);
  camera.hidden = !live || review;
  player.hidden = !review;
  $('placeholder').hidden = Boolean(live || review);
  $('placeholder-text').textContent = permissionPending ? 'Waiting for permission…' : 'Turn on your camera to start';
  $('enable').disabled = permissionPending || busy();
  $('camera-state').textContent = review ? 'Loop preview' : live ? 'Camera on' : 'Camera off';
  $('camera-toggle').hidden = !live || review;
  $('camera-toggle').disabled = busy();
  $('recording').hidden = state !== 'recording';
  hold.disabled = heldPointer === undefined && heldKey === undefined && (review || !live || busy() || locked || segments.length >= 20 || limit - used() < minimum);
  $('toggle').disabled = review || (state !== 'recording' && state !== 'starting' &&
    (!live || busy() || locked || segments.length >= 20 || limit - used() < minimum));
  $('toggle').textContent = state === 'recording' || state === 'starting' ? 'Stop recording' : 'Start recording';
  $('duration').textContent = `${used().toFixed(1)} / ${limit.toFixed(1)} s`;
  $('budget').value = used();
  $('play').textContent = review ? 'Stop preview' : 'Play loop';
  $('play').disabled = !segments.length || busy();
  $('clear').disabled = !segments.length || busy() || locked;
  $('crop').disabled = !segments.length || busy() || locked;
  $('empty').hidden = Boolean(segments.length);
  $('segments').inert = busy() || review || locked;
  document.dispatchEvent(new Event('blipp-draft'));
}

function cameraOff() {
  stopRecording();
  const old = stream;
  stream = undefined;
  camera.srcObject = null;
  old?.getTracks().forEach(track => track.stop());
  sync();
}

$('enable').addEventListener('click', async () => {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
    status('Open this preview on localhost or HTTPS in a current Firefox or Chrome browser.');
    return;
  }
  permissionPending = true;
  sync();
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 720, max: 1920 }, height: { ideal: 720, max: 1080 }, frameRate: { ideal: 30, max: 30 } },
        audio: true,
      });
    } catch (error) {
      if (!['NotAllowedError', 'NotFoundError', 'NotReadableError'].includes(error.name)) throw error;
      stream = await navigator.mediaDevices.getUserMedia({ video: true });
    }
    const activeStream = stream;
    for (const track of activeStream.getTracks()) {
      track.addEventListener('ended', () => {
        if (activeStream !== stream) return;
        cameraOff();
        status('A camera or microphone was disconnected. Enable the camera to continue.');
      });
    }
    camera.srcObject = stream;
    status(recordingFormat(stream).stream.getAudioTracks().length ? 'Record a segment, then edit it in the timeline.' :
      'Microphone is unavailable. Segments will be silent.');
  } catch (error) {
    cameraOff();
    status(stream === undefined && error instanceof Error && error.message.startsWith('For publishing') ? error.message :
      'Camera unavailable. Check browser permissions and whether another app is using it.');
  } finally {
    permissionPending = false;
    sync();
  }
});
$('camera-toggle').addEventListener('click', () => { cameraOff(); status('Camera off.'); });

function startRecording() {
  const remaining = limit - used();
  if (busy() || playing || locked || !available() || segments.length >= 20 || remaining < minimum) return;
  try {
    const format = recordingFormat(stream);
    const recorder = new MediaRecorder(format.stream, { mimeType: format.mimeType, videoBitsPerSecond: 2_500_000 });
    const task = { recorder, chunks: [], elapsed: 0, started: 0, stopRequested: false, failed: false };
    capture = task;
    state = 'starting';
    recorder.addEventListener('dataavailable', event => {
      if (event.data.size) task.chunks.push(event.data);
    });
    recorder.addEventListener('start', () => {
      if (capture !== task || state !== 'starting') return;
      task.started = performance.now();
      state = 'recording';
      captureTimer = setTimeout(stopRecording, Math.max(100, (remaining - (publishingMode ? 0.12 : 0)) * 1000));
      if (task.stopRequested) stopRecording();
      else sync();
    });
    recorder.addEventListener('error', () => {
      task.failed = true;
      status('Recording failed. Your earlier segments are intact.');
      stopRecording();
    });
    recorder.addEventListener('stop', () => {
      if (capture !== task) return;
      clearTimeout(captureTimer);
      const duration = Math.min(remaining, task.elapsed || (task.started ? (performance.now() - task.started) / 1000 : 0));
      if (!task.failed && duration >= minimum && task.chunks.length) {
        const blob = new Blob(task.chunks, { type: recorder.mimeType || task.chunks[0].type });
        // Leave one frame of headroom between the wall clock and the encoded video track.
        const end = publishingMode ? Math.floor((duration - 0.055) * 1000) / 1000 : duration;
        if (end >= 0.1) {
          segments.push({ blob, url: URL.createObjectURL(blob), duration, maxEnd: end, start: 0, end });
          status(remaining - duration < minimum ? 'Recording limit reached.' : 'Segment added.');
        } else {
          status('Segment was too short. Record for at least a moment.');
        }
      } else if (!task.failed) {
        status('Segment was too short. Record for at least a moment.');
      }
      capture = undefined;
      state = 'idle';
      renderTimeline();
    }, { once: true });
    recorder.start();
    status('Recording segment…');
  } catch {
    capture = undefined;
    state = 'idle';
    status('The browser could not start recording.');
  }
  sync();
}

function stopRecording() {
  if (!capture) return;
  if (state === 'starting') {
    capture.stopRequested = true;
    return;
  }
  if (state !== 'recording') return;
  clearTimeout(captureTimer);
  capture.elapsed = (performance.now() - capture.started) / 1000;
  state = 'stopping';
  if (capture.recorder.state !== 'inactive') capture.recorder.stop();
  sync();
}

hold.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || heldPointer !== undefined) return;
  event.preventDefault();
  heldPointer = event.pointerId;
  hold.setPointerCapture(event.pointerId);
  startRecording();
});
function releaseHold(event) {
  if (event.pointerId !== heldPointer) return;
  heldPointer = undefined;
  stopRecording();
  sync();
}
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) hold.addEventListener(event, releaseHold);
hold.addEventListener('keydown', event => {
  if (event.key !== ' ' && event.key !== 'Enter') return;
  event.preventDefault();
  if (event.repeat || heldKey !== undefined) return;
  heldKey = event.key;
  startRecording();
});
hold.addEventListener('keyup', event => {
  if (event.key !== heldKey) return;
  event.preventDefault();
  heldKey = undefined;
  stopRecording();
  sync();
});
hold.addEventListener('blur', () => {
  if (heldKey === undefined) return;
  heldKey = undefined;
  stopRecording();
  sync();
});
$('toggle').addEventListener('click', () => { if (busy()) stopRecording(); else startRecording(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stopRecording(); stopPreview(); }
});
window.addEventListener('pagehide', cameraOff);

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function renderTimeline() {
  $('segments').replaceChildren(...segments.map((segment, index) => {
    const row = element('li');
    const heading = element('div', '', 'segment-head');
    const name = element('strong', `Segment ${index + 1}`);
    const actions = element('div', '', 'segment-actions');
    const times = element('span', '', 'segment-time');
    const range = (label, key) => {
      const wrapper = element('label', label);
      const slider = element('input');
      Object.assign(slider, { type: 'range', min: 0, max: segment.maxEnd, step: 'any', value: segment[key] });
      slider.setAttribute('aria-label', `Segment ${index + 1} ${label.toLowerCase()}`);
      slider.addEventListener('input', () => {
        const value = Number(slider.value);
        segment[key] = key === 'start' ? Math.max(0, Math.min(value, segment.end - 0.1)) : Math.max(value, segment.start + 0.1);
        slider.value = segment[key];
        updateTime();
      });
      wrapper.append(slider);
      return wrapper;
    };
    function updateTime() {
      times.textContent = `${segment.start.toFixed(2)}–${segment.end.toFixed(2)} s`;
    }
    function action(text, disabled, run) {
      const button = element('button', text);
      button.disabled = disabled;
      button.setAttribute('aria-label', `${text} segment ${index + 1}`);
      button.addEventListener('click', () => { run(); renderTimeline(); });
      actions.append(button);
    }
    action('Earlier', index === 0, () => { [segments[index - 1], segments[index]] = [segment, segments[index - 1]]; });
    action('Later', index === segments.length - 1, () => { [segments[index + 1], segments[index]] = [segment, segments[index + 1]]; });
    action('Delete', false, () => { segments.splice(index, 1); URL.revokeObjectURL(segment.url); });
    updateTime();
    heading.append(name, actions);
    row.append(heading, times, range('Trim start', 'start'), range('Trim end', 'end'));
    return row;
  }));
  sync();
}

function cropPreview() {
  if (!player.videoWidth || !player.videoHeight) return;
  const frame = $('frame');
  const width = frame.clientWidth;
  const height = frame.clientHeight;
  const scale = Math.max(width / player.videoWidth, height / player.videoHeight) * Number($('zoom').value);
  const scaledWidth = player.videoWidth * scale;
  const scaledHeight = player.videoHeight * scale;
  player.style.width = `${scaledWidth}px`;
  player.style.height = `${scaledHeight}px`;
  player.style.left = `${(width - scaledWidth) * Number($('pan-x').value)}px`;
  player.style.top = `${(height - scaledHeight) * Number($('pan-y').value)}px`;
}
for (const id of ['zoom', 'pan-x', 'pan-y']) $(id).addEventListener('input', cropPreview);
new ResizeObserver(cropPreview).observe($('frame'));

function waitFor(event, signal, timeout = 3000) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const finish = error => {
      clearTimeout(timer);
      player.removeEventListener(event, success);
      player.removeEventListener('error', failure);
      signal.removeEventListener('abort', canceled);
      if (error) reject(error); else resolve();
    };
    const success = () => finish();
    const failure = () => finish(new Error('Unreadable segment'));
    const canceled = () => finish(signal.reason);
    const timer = setTimeout(failure, timeout);
    player.addEventListener(event, success);
    player.addEventListener('error', failure);
    signal.addEventListener('abort', canceled);
  });
}

async function showSegment(segment, signal) {
  if (player.getAttribute('src') !== segment.url) {
    player.src = segment.url;
    if (player.readyState < 1) await waitFor('loadedmetadata', signal);
  }
  cropPreview();
  const end = Math.min(segment.end, Number.isFinite(player.duration) ? player.duration : segment.end);
  const start = Math.min(segment.start, Math.max(0, end - 0.1));
  if (Math.abs(player.currentTime - start) > 0.005) {
    player.currentTime = start;
    if (player.seeking) await waitFor('seeked', signal);
  }
  await player.play();
  await new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    let animation;
    const finish = error => {
      cancelAnimationFrame(animation);
      player.removeEventListener('ended', ended);
      player.removeEventListener('error', failed);
      signal.removeEventListener('abort', canceled);
      if (error) reject(error); else resolve();
    };
    const ended = () => finish();
    const failed = () => finish(new Error('Playback failed'));
    const canceled = () => finish(signal.reason);
    const check = () => {
      if (player.currentTime >= end || player.ended) finish();
      else animation = requestAnimationFrame(check);
    };
    player.addEventListener('ended', ended);
    player.addEventListener('error', failed);
    signal.addEventListener('abort', canceled);
    animation = requestAnimationFrame(check);
  });
  player.pause();
}

async function playLoop() {
  if (!segments.length || busy()) return;
  const controller = new AbortController();
  const snapshot = segments.map(segment => ({ ...segment }));
  playing = controller;
  sync();
  status('Playing the edited loop.');
  try {
    while (!controller.signal.aborted) {
      for (const segment of snapshot) await showSegment(segment, controller.signal);
    }
  } catch {
    if (!controller.signal.aborted) status('This browser could not play the selected segment.');
  } finally {
    if (playing === controller) stopPreview(false);
  }
}
function stopPreview(showStatus = true) {
  if (!playing) return;
  playing.abort();
  playing = undefined;
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (showStatus) status('Preview stopped.');
  sync();
}
$('play').addEventListener('click', () => { if (playing) stopPreview(); else void playLoop(); });
export function clearDraft() {
  stopPreview(false);
  segments.splice(0).forEach(segment => URL.revokeObjectURL(segment.url));
  status('Timeline cleared.');
  renderTimeline();
}
$('clear').addEventListener('click', clearDraft);
sync();
