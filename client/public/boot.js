// Loaded from index.html (kept out of an inline <script> so the Content-Security-Policy can forbid inline scripts).
// Installed iPhone app (home screen, black-translucent status bar): the page runs under the
// status bar. Some iOS versions report env(safe-area-inset-top) = 0 there, which puts the
// header (and the menu button) under the clock, where taps go to the system. When that
// happens, push the header down by the status-bar height for this screen size.
(function () {
  var standalone = window.navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  var ios = /iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1 && /Mobile/.test(navigator.userAgent));
  if (!standalone || !ios) return;
  var probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;visibility:hidden;pointer-events:none;height:env(safe-area-inset-top,0px)';
  document.body.appendChild(probe);
  function guess() {
    var h = Math.max(screen.width, screen.height);
    if (h >= 852) return 59;   // Dynamic Island phones (14 Pro and later, 15, 16, 17)
    if (h >= 844) return 47;   // 12 / 13 / 14
    if (h >= 812) return 44;   // X / XS / 11 Pro / mini
    return 20;                 // home-button phones
  }
  function fix() {
    var root = document.documentElement;
    var portrait = window.innerHeight > window.innerWidth;
    var reported = probe.offsetHeight;
    // the page fills the whole screen = it is under the status bar
    var underBar = window.innerHeight >= Math.max(screen.width, screen.height) - 2 || window.innerHeight >= screen.height - 2;
    if (reported > 0 || !portrait || !underBar) root.style.removeProperty('--safe-top');
    else root.style.setProperty('--safe-top', guess() + 'px');
  }
  fix();
  window.addEventListener('resize', fix);
  window.addEventListener('orientationchange', function () { setTimeout(fix, 300); });
  window.addEventListener('pageshow', fix);
})();
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  });
}

// New version check (2026-11-28). The installed app can stay open for days and only loads a new
// version when it is closed and opened again. When the app comes back on screen, ask the server
// which bundle is current; if it differs, show a small "tap to update" bar. Never reload on its own:
// a replay or a half-filled form would be lost.
(function () {
  var busy = false, last = 0, shown = false;
  function loaded() {
    var s = document.querySelector('script[src*="/assets/index-"]');
    var m = s && s.getAttribute('src').match(/index-[A-Za-z0-9_-]+\.js/);
    return m ? m[0] : null;
  }
  function bar() {
    if (shown) return;
    shown = true;
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'New version ready - tap to update';
    b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483647;' +
      'background:#5b6cff;color:#fff;border:0;border-radius:20px;padding:10px 18px;white-space:nowrap;font:600 14px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.4)';
    b.addEventListener('click', function () { location.reload(); });
    document.body.appendChild(b);
  }
  function check() {
    var have = loaded();
    if (!have || busy || shown || Date.now() - last < 60000) return;
    busy = true; last = Date.now();
    // ?vcheck: the service worker lets this request through to the server (never from its cache)
    fetch('/?vcheck=1', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (html) {
      var m = html.match(/index-[A-Za-z0-9_-]+\.js/);
      if (m && m[0] !== have) bar();
    }).catch(function () {}).then(function () { busy = false; });
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') check(); });
  window.addEventListener('focus', check);
  setInterval(check, 30 * 60000);
})();
