// --- Web Push ---
let pushSubscription = null;

async function initPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    document.getElementById('pushStatus').textContent = 'Push not supported in this browser';
    document.getElementById('pushToggle').style.display = 'none';
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    pushSubscription = await reg.pushManager.getSubscription();
    updatePushUI();
  } catch (e) {
    document.getElementById('pushStatus').textContent = 'Service worker error: ' + e.message;
  }
}

// The relay only ever hears about a subscription when somebody taps the toggle, so its copy is a
// snapshot of that one moment -- while the browser hands out a new endpoint of its own accord (a
// reinstall, a long idle, a subscription it decided to retire). Nothing reports that: the toggle
// reads Enabled because it asks the BROWSER, and the relay goes on pushing to the old endpoint,
// which APNs answers 201 for whether or not anything is behind it. Re-sending the live
// subscription on every connect closes that: the relay dedupes by value, so an unchanged one
// costs a few hundred bytes and a rotated one is registered before the next block -- and the
// relay's "Push subscription added" line then says, in the log, that a rotation is what happened.
async function resyncPushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    if (!sub) return;
    pushSubscription = sub;
    updatePushUI();
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({type: 'push_subscribe', subscription: sub.toJSON()}));
    }
  } catch (e) {}
}

function updatePushUI() {
  const btn = document.getElementById('pushToggle');
  const status = document.getElementById('pushStatus');
  if (pushSubscription) {
    btn.textContent = 'Disable Push';
    btn.style.background = 'var(--red)';
    status.innerHTML = '<span style="color:var(--green)">● Enabled</span>';
  } else {
    btn.textContent = 'Enable Push';
    btn.style.background = 'var(--green)';
    status.innerHTML = '<span style="color:var(--muted)">○ Disabled</span>';
  }
}

async function togglePush() {
  if (pushSubscription) {
    // Unsubscribe
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({type: 'push_unsubscribe', subscription: pushSubscription.toJSON()}));
    }
    await pushSubscription.unsubscribe();
    pushSubscription = null;
    updatePushUI();
  } else {
    // Subscribe
    try {
      const relayUrl = localStorage.getItem('herdr_relay_url') || '';
      const httpUrl = relayUrl.replace('wss://', 'https://').replace('ws://', 'http://');
      const resp = await fetch(httpUrl + '/api/vapid-public-key');
      const {publicKey} = await resp.json();
      if (!publicKey) {
        document.getElementById('pushStatus').textContent = 'VAPID key not configured on relay';
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      pushSubscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({type: 'push_subscribe', subscription: pushSubscription.toJSON()}));
      }
      updatePushUI();
    } catch (e) {
      document.getElementById('pushStatus').textContent = 'Error: ' + e.message;
    }
  }
}

// A blocked push carries the pane that asked, as `url: "/?pane=<id>"`. A tap delivers it in one of
// two ways (sw.js). With no window open, the worker opens that URL. With a window open, the worker
// posts `{type: 'navigate', url}` to it. The id waits in `pendingPane` for the next `agents`
// message, because only a snapshot says which panes exist. A snapshot is the whole herd, so the
// link is spent when the snapshot does not list its pane. A link kept for later would pull the
// reader out of the session they opened next.
// The link names the host too now (`?pane=<id>&host=<host>`), because the pane behind a
// notification can be on a machine other than this one and `w1:p2` exists on both. A link without
// one is resolved against the panes that carry the id: see resolvePendingPane.
let pendingPane = null;
// Whether the link that set `pendingPane` named no host, which is every link written before the
// field existed. Only those are resolved across hosts; a link that named its host means it.
let pendingPaneBare = false;
let herdSnapshotSeen = false;

function pushLinkTarget(params) {
  const id = params.get('pane');
  if (!id) return null;
  pendingPaneBare = !params.get('host');
  return paneKey(params.get('host'), id);
}

// Which pane a link that named no host is for.
//
// An old link's bare id reads as this machine's, and this machine may well not have it: the pane
// behind a push can be on any host the relay polls. So a bare id this machine has no pane for is
// looked up in the panes that do carry it -- exactly one host answers, and that pane opens. Two
// hosts carrying it is not a guess worth making, so nothing opens and nothing is said about it.
function resolvePendingPane(key) {
  if (!key) return null;
  if (paneById(key)) return key;
  if (!pendingPaneBare) return null;
  const {id} = splitKey(key);
  const carries = agents.concat(shellPanes).filter(p => p.pane_id === id);
  return carries.length === 1 ? paneKey(paneHost(carries[0]), id) : null;
}

function openPendingPane() {
  herdSnapshotSeen = true;
  const target = resolvePendingPane(pendingPane);
  pendingPane = null;
  pendingPaneBare = false;
  if (target) openTerminal(target);
}

function followPushLink(url) {
  let key = null;
  try { key = pushLinkTarget(new URL(url, location.href).searchParams); } catch (e) { return; }
  if (!key) return;
  pendingPane = key;
  if (herdSnapshotSeen) openPendingPane();
}

pendingPane = pushLinkTarget(new URLSearchParams(location.search));

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'navigate') followPushLink(e.data.url);
  });
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

initPush();
