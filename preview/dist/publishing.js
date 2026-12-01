import { clearDraft, enablePublishing, getDraft, leaveStudio, setDraftLocked } from './studio.js';

const $ = id => document.getElementById(id);
const accounts = new Map();
const uuids = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
let account = 'creator';
let view = 'studio';
let attempt;
let sending = false;
let switching = false;
let shown;
let feedBusy = false;
let reviewBusy = false;
const reviewURLs = new Set();

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function request(path, options = {}) {
  const { token = accounts.get(account), body, method = 'GET', headers = {} } = options;
  const response = await fetch(path, {
    method, cache: 'no-store',
    headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body && !(body instanceof Blob) && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body && { body: body instanceof Blob ? body : JSON.stringify(body) }),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new ApiError(response.status, problem?.error ?? 'Request failed (' + response.status + ')');
  }
  if (response.status === 204) return;
  return response.headers.get('Content-Type')?.includes('application/json') ? response.json() : response.blob();
}

const states = {
  queued: 'Queued for processing',
  processing: 'Processing the clip',
  review: 'Awaiting moderator approval',
  published: 'Published · available in the feed',
  rejected: 'Rejected by moderation',
  failed: 'Processing failed',
  deleted: 'Deleted',
};
function publishStatus(text) { $('publish-status').textContent = text; }
function updateControls() {
  $('publish-panel').hidden = account !== 'creator';
  $('publish').disabled = sending || switching || Boolean(attempt?.video) || attempt?.state === 'deleted' ||
    (!attempt && !getDraft()) || !accounts.has('creator');
  $('publish').textContent = attempt && !attempt.video && !sending ? 'Retry publish' : 'Publish';
  $('cancel-publish').hidden = !attempt || Boolean(attempt.video) || attempt.state === 'deleted';
  $('cancel-publish').disabled = sending || switching;
  $('delete-post').hidden = !attempt?.video || attempt.state === 'deleted';
  $('delete-post').disabled = sending;
  $('new-draft').hidden = !['published', 'rejected', 'failed', 'deleted'].includes(attempt?.state);
  $('account').disabled = sending || switching;
}
document.addEventListener('blipp-draft', updateControls);

async function signIn(next, force = false) {
  if (!force && accounts.has(next)) return accounts.get(next);
  const { token } = await request('/desktop/sign-in', { method: 'POST', body: { account: next } });
  accounts.set(next, token);
  return token;
}

function showState(result) {
  attempt.video = result.id;
  attempt.state = result.state;
  publishStatus(`${states[result.state] ?? result.state} · Post ID ${result.id}`);
  updateControls();
}
async function refreshStatus() {
  const target = attempt;
  if (!target?.video || sending || !['queued', 'processing', 'review'].includes(target.state)) return;
  const observed = target.state;
  try {
    const result = await request('/v1/videos/' + target.video, { token: accounts.get('creator') });
    if (attempt === target && !sending && target.state === observed) showState(result);
  } catch (error) {
    if (attempt !== target || sending || target.state !== observed) return;
    if (error.status === 401) await signIn('creator', true).catch(() => {});
    publishStatus('Status temporarily unavailable. Retrying…');
  }
}
async function uploadSegment(target, segment) {
  const root = '/v1/capture-sessions/' + target.session + '/segments/';
  const token = accounts.get('creator');
  if (!segment.sha256) {
    const digest = await crypto.subtle.digest('SHA-256', await segment.blob.arrayBuffer());
    segment.sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  const reserve = () => request(root + segment.id, {
    token, method: 'PUT', body: { bytes: segment.blob.size, sha256: segment.sha256 },
  });
  let grant;
  try {
    grant = await reserve();
  } catch (error) {
    if (error.status !== 410 || target.submitted) throw error;
    segment.id = crypto.randomUUID();
    grant = await reserve();
  }
  if (!grant.received) {
    await request(root + segment.id + '/bytes', {
      token, method: 'PUT', body: segment.blob,
      headers: { 'Content-Type': 'application/octet-stream', 'Blipp-Upload-Token': grant.token },
    });
  }
}

$('publish').addEventListener('click', async () => {
  if (sending || account !== 'creator' || attempt?.video) return;
  if (!attempt) {
    const draft = getDraft();
    if (!draft) return;
    if (draft.segments.some(segment => !segment.blob.type.startsWith('video/mp4'))) {
      publishStatus('Record a new draft in Chrome with H.264 MP4 support before publishing.');
      return;
    }
    attempt = {
      ...draft, session: crypto.randomUUID(), requestId: crypto.randomUUID(),
      segments: draft.segments.map(segment => ({ ...segment, id: crypto.randomUUID() })),
    };
    setDraftLocked(true);
  }
  sending = true;
  updateControls();
  const target = attempt;
  try {
    const token = await signIn('creator');
    const session = '/v1/capture-sessions/' + target.session;
    if (!target.submitted) {
      publishStatus('Opening capture session…');
      const result = await request(session, { token, method: 'PUT' });
      if (Date.parse(result.expires_at) <= Date.now()) {
        target.session = crypto.randomUUID();
        throw new Error('Capture session expired. Retry publish to open a new one.');
      }
      for (const [index, segment] of target.segments.entries()) {
        publishStatus(`Uploading segment ${index + 1} of ${target.segments.length}…`);
        await uploadSegment(target, segment);
      }
      target.submission = {
        requestId: target.requestId,
        manifest: {
          edits: target.segments.map(({ id, startMs, endMs }) => ({ segment: id, startMs, endMs })),
          crop: target.crop,
        },
      };
      // Set before transmitting: a retry must send the exact same request even if the response was lost.
      target.submitted = true;
    }
    publishStatus('Submitting for processing…');
    showState(await request('/v1/capture-sessions/' + target.session + '/publish', {
      token, method: 'POST', body: target.submission,
    }));
  } catch (error) {
    if (error.status === 401) await signIn('creator', true).catch(() => {});
    if (error.status === 410 && target.submitted) {
      target.state = 'deleted';
      publishStatus('This submission is no longer available. Start a new draft.');
    } else {
      publishStatus(`Publish paused. ${error.message} Retry publish to resume.`);
    }
  } finally {
    sending = false;
    updateControls();
  }
});

$('cancel-publish').addEventListener('click', async () => {
  if (!attempt || attempt.video || sending || account !== 'creator') return;
  sending = true;
  updateControls();
  try {
    // The original publish may have committed. Seal off that session before allowing new IDs.
    try {
      await request('/v1/capture-sessions/' + attempt.session, { method: 'DELETE' });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    attempt = undefined;
    setDraftLocked(false);
    publishStatus('Submission canceled. Your timeline is ready to edit.');
  } catch (error) {
    publishStatus('Cancellation failed. ' + error.message);
  } finally {
    sending = false;
    updateControls();
  }
});

$('delete-post').addEventListener('click', async () => {
  if (!attempt?.video || sending || account !== 'creator') return;
  sending = true;
  updateControls();
  try {
    await request('/v1/videos/' + attempt.video, { method: 'DELETE' });
    showState({ id: attempt.video, state: 'deleted' });
  } catch (error) {
    publishStatus('Delete failed. ' + error.message);
  } finally {
    sending = false;
    updateControls();
  }
});
$('new-draft').addEventListener('click', () => {
  attempt = undefined;
  clearDraft();
  setDraftLocked(false);
  publishStatus('');
  updateControls();
});

function button(label, handler) {
  const element = document.createElement('button');
  element.textContent = label;
  element.type = 'button';
  element.addEventListener('click', handler);
  return element;
}
function card(id) {
  const element = document.createElement('article');
  const label = document.createElement('strong');
  label.textContent = 'Blipp ' + id.slice(0, 8);
  element.append(label);
  return element;
}
function video(url) {
  const element = document.createElement('video');
  element.src = url;
  element.controls = element.loop = element.playsInline = true;
  return element;
}
function clearPlayback() {
  if (!shown) return;
  const player = $('feed-player').querySelector('video');
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
  URL.revokeObjectURL(shown.url);
  $('feed-player').replaceChildren();
  shown = undefined;
}
async function openPost(id) {
  clearPlayback();
  if (!uuids.test(id)) {
    $('feed-status').textContent = 'Enter a valid post ID.';
    return;
  }
  const identity = account;
  $('feed-status').textContent = 'Opening post…';
  try {
    const content = await request('/v1/videos/' + id + '/playback');
    if (identity !== account || view !== 'feed') return;
    const url = URL.createObjectURL(content);
    const player = video(url);
    clearPlayback();
    shown = { id, url };
    $('feed-player').append(player);
    $('feed-status').textContent = 'Post ready to play.';
    void player.play().catch(() => {});
  } catch (error) {
    if (identity === account && view === 'feed') {
      $('feed-status').textContent = error.status === 404 ? 'This post is unavailable.' : error.message;
    }
  }
}
$('open-post').addEventListener('submit', event => {
  event.preventDefault();
  void openPost($('post-id').value.trim());
});
async function refreshFeed() {
  if (feedBusy || view !== 'feed') return;
  feedBusy = true;
  const identity = account;
  try {
    const { items } = await request('/v1/feed');
    if (identity !== account || view !== 'feed') return;
    if (shown && !items.some(item => item.id === shown.id)) {
      // A direct post may be older than the first feed page. Reauthorize via HEAD.
      const result = await fetch('/v1/videos/' + shown.id + '/playback', {
        method: 'HEAD', cache: 'no-store', headers: { Authorization: 'Bearer ' + accounts.get(identity) },
      });
      if (identity !== account || view !== 'feed') return;
      if (result.status === 404) {
        clearPlayback();
        $('feed-status').textContent = 'This post is unavailable.';
      }
    }
    $('feed-items').replaceChildren(...items.map(item => {
      const element = card(item.id);
      element.append(button('Play clip', () => void openPost(item.id)));
      return element;
    }));
    if (!items.length && !$('feed-status').textContent) $('feed-status').textContent = 'No approved clips yet.';
  } catch (error) {
    if (identity === account) $('feed-status').textContent = 'Feed unavailable. ' + error.message;
  } finally { feedBusy = false; }
}
$('refresh-feed').addEventListener('click', () => void refreshFeed());

function clearReview() {
  for (const player of $('moderation-items').querySelectorAll('video')) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
  for (const url of reviewURLs) URL.revokeObjectURL(url);
  reviewURLs.clear();
  $('moderation-items').replaceChildren();
}
async function refreshQueue() {
  if (view !== 'moderation' || account !== 'moderator' || reviewBusy) return;
  reviewBusy = true;
  try {
    const queue = await request('/v1/moderation/videos');
    if (account !== 'moderator' || view !== 'moderation') return;
    clearReview();
    $('moderation-status').textContent = queue.length ? 'Clips awaiting review' : 'No clips awaiting review.';
    for (const item of queue) {
      const element = card(item.id);
      const preview = button('Review clip', async () => {
        preview.disabled = true;
        try {
          const content = await request('/v1/moderation/videos/' + item.id + '/playback');
          if (!element.isConnected || account !== 'moderator' || view !== 'moderation') return;
          const url = URL.createObjectURL(content);
          reviewURLs.add(url);
          element.append(video(url));
        } catch (error) {
          $('moderation-status').textContent = error.message;
          preview.disabled = false;
        }
      });
      element.append(preview, ...['approve', 'reject'].map(decision => button(
        decision === 'approve' ? 'Approve' : 'Reject', async () => {
          try {
            await request('/v1/moderation/videos/' + item.id + '/decision', { method: 'PUT', body: { decision } });
            await refreshQueue();
            void refreshStatus();
          } catch (error) { $('moderation-status').textContent = error.message; }
        },
      )));
      $('moderation-items').append(element);
    }
  } catch (error) {
    $('moderation-status').textContent = 'Queue unavailable. ' + error.message;
  } finally { reviewBusy = false; }
}
$('refresh-moderation').addEventListener('click', () => void refreshQueue());

function navigate(next) {
  if (next !== 'studio') leaveStudio();
  if (next !== 'feed') clearPlayback();
  if (next !== 'moderation') clearReview();
  view = next;
  for (const tab of document.querySelectorAll('[data-view]')) {
    const name = tab.dataset.view;
    $(name + '-view').hidden = name !== next;
    tab.setAttribute('aria-current', name === next ? 'page' : 'false');
  }
  if (next === 'feed') void refreshFeed();
  if (next === 'moderation') void refreshQueue();
}
for (const tab of document.querySelectorAll('[data-view]')) tab.addEventListener('click', () => navigate(tab.dataset.view));
$('account').addEventListener('change', async event => {
  const next = event.target.value;
  switching = true;
  updateControls();
  try {
    await signIn(next);
    clearPlayback();
    clearReview();
    account = next;
    document.querySelector('[data-view="moderation"]').hidden = next !== 'moderator';
    $('feed-status').textContent = '';
    navigate(next === 'moderator' ? 'moderation' : next === 'viewer' ? 'feed' : 'studio');
  } catch (error) {
    $('account').value = account;
    const message = 'Sign-in failed. ' + error.message;
    if (view === 'feed') $('feed-status').textContent = message;
    else if (view === 'moderation') $('moderation-status').textContent = message;
    else publishStatus(message);
  } finally {
    switching = false;
    updateControls();
  }
});

async function start() {
  const config = await request('/desktop/config').catch(() => null);
  if (!Array.isArray(config?.accounts)) return; // Standalone webcam preview.
  enablePublishing();
  $('desktop-controls').hidden = false;
  document.querySelector('[data-view="moderation"]').hidden = true;
  try { await signIn('creator'); }
  catch (error) { publishStatus('Sign-in failed. ' + error.message); }
  navigate('studio');
  updateControls();
  setInterval(() => { void refreshStatus(); void refreshFeed(); }, 2000);
}
void start();
