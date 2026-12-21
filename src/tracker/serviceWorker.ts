/**
 * Registers the offline worker for each page. An open page keeps running its old code after a release while new
 * data still syncs into it, so offer a reload when a newer worker takes over.
 */
export function registerServiceWorker(...pages: string[]) {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  let outdated = Boolean(sw.controller); // no controller: first visit, already the newest version
  sw.addEventListener('controllerchange', () => {
    if (outdated) offerReload();
    outdated = true;
  });
  for (const page of pages) {
    sw.register(`${import.meta.env.BASE_URL}tracker-sw.js`, { scope: `${import.meta.env.BASE_URL}${page}` })
      .then((reg) => {
        // Browsers only look for a new version on page load; a tab left open never would.
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') reg.update().catch(() => {}); // offline: try again next time
        });
      })
      .catch((err) => console.error('ServiceWorker registration failed: ', err));
  }
}

function offerReload() {
  if (document.getElementById('new-version')) return;
  const btn = document.createElement('button');
  btn.id = 'new-version';
  btn.type = 'button';
  btn.textContent = 'New version ready. Tap to update.';
  btn.style.cssText =
    'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9999;padding:12px 18px;border:0;border-radius:8px;background:#00e5a0;color:#06110d;font:600 16px system-ui,sans-serif;box-shadow:0 4px 16px #0008';
  btn.onclick = () => {
    btn.disabled = true;
    btn.textContent = 'Updating…';
    setTimeout(() => location.reload(), 1000); // the tap may have just saved a field; let that write finish
  };
  document.body.append(btn);
}
