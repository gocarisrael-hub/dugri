// WHAT THE PERSON HOLDING THIS KEY IS ALLOWED TO SEE.
//
// There are two admin keys now: the owner's, and a staff key for someone who
// works the orders but has no business with the money. This file is the polite
// half of that — it trims the nav down to the pages a worker may use, and puts a
// plain Hebrew refusal on the ones she may not, so she is never staring at a
// page that half-loads and then 403s.
//
// It is NOT the security. Every admin route re-checks the key's scope on the
// server (requireAdmin), on every request. Hiding a link has never stopped
// anyone typing a URL, and nothing here is trusted to.
(function () {
  'use strict';

  // The worker's three pages: the orders themselves, the template list, and the
  // typography editor the list opens. The editor has no nav of its own and is
  // reachable only through the list, which is why the list is here too.
  var STAFF_PAGES = ['admin.html', 'admin-templates.html', 'admin-bench.html'];

  // BUYME's reviewer (GIFT_REVIEW_KEY, server/review-access.js) has one page:
  // the vouchers of the orders marked for review. Every other admin page sends
  // her there, the orders page included, since that is the link she is given.
  var REVIEWER_PAGE = 'admin-review.html';

  function currentPage() {
    var last = location.pathname.split('/').pop();
    return last || 'index.html';
  }

  // The key as the page itself resolves it: the URL first, then the slot the
  // dashboard writes when the owner launches edit mode.
  function adminKey() {
    var fromUrl = new URLSearchParams(location.search).get('key');
    if (fromUrl) return fromUrl;
    try {
      return localStorage.getItem('dugri_admin_key') || '';
    } catch {
      return ''; // private mode — the URL was the only source anyway
    }
  }

  // TAKE THE MONEY OUT OF THE PAGE, not just off the screen.
  //
  // The CSS hides `[data-money]` from the first paint, which is what stops it
  // flashing up while the role is still in flight — but hidden is not gone: the
  // number is still in the markup, and the orders page rebuilds its tiles on
  // every poll, so a one-off removal would be undone five seconds later.
  //
  // So: strip what is there, then keep stripping whatever is drawn next.
  function stripMoney() {
    var els = document.querySelectorAll('[data-money]');
    for (var i = 0; i < els.length; i++) els[i].remove();
  }

  function keepMoneyOut() {
    stripMoney();
    if (typeof MutationObserver !== 'function' || !document.body) return;
    new MutationObserver(function () {
      // Cheap: the query runs on a small admin page, and only re-enters the DOM
      // when the poll has actually rebuilt a tile.
      if (document.querySelector('[data-money]')) stripMoney();
    }).observe(document.body, { childList: true, subtree: true });
  }

  function trimNav() {
    var nav = document.getElementById('nav');
    if (!nav) return;
    var links = nav.querySelectorAll('a');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var page = a.dataset.page || (a.getAttribute('href') || '').split('?')[0];
      if (STAFF_PAGES.indexOf(page) === -1) a.remove();
    }
  }

  // A page the worker may not open. Say so in her own language, name what she
  // CAN do, and give her the way there — a bare 403 reads as "the key is wrong"
  // and sends her looking for a better one, which is the opposite of true.
  function refuse() {
    var key = adminKey();
    var qs = key ? '?key=' + encodeURIComponent(key) : '';
    var wrap = document.createElement('div');
    wrap.setAttribute('data-testid', 'staff-no-access');
    wrap.setAttribute(
      'style',
      'max-width:34rem;margin:14vh auto;padding:0 1.25rem;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;' +
        'direction:rtl;text-align:right;color:#141414;line-height:1.7'
    );
    var h = document.createElement('h1');
    h.textContent = 'אין הרשאה לעמוד הזה';
    h.setAttribute('style', 'font-size:1.6rem;font-weight:600;margin:0 0 .6rem');
    var p = document.createElement('p');
    p.textContent = 'המפתח שלך תקין, אבל העמוד הזה מיועד לבעלת העסק בלבד.';
    p.setAttribute('style', 'margin:0 0 1.4rem;color:#5f5a54');
    var a = document.createElement('a');
    a.href = 'admin.html' + qs;
    a.textContent = 'לניהול ההזמנות ‹';
    a.setAttribute(
      'style',
      'display:inline-block;background:#141414;color:#fff;padding:.7rem 1.4rem;text-decoration:none;font-weight:500'
    );
    wrap.appendChild(h);
    wrap.appendChild(p);
    wrap.appendChild(a);
    document.body.textContent = '';
    document.body.appendChild(wrap);
  }

  var key = adminKey();
  if (!key) return; // no key at all — the page's own missing-key message covers it

  // MARK THE PAGE BEFORE IT PAINTS. The role takes a round trip to learn, and a
  // revenue tile that appears and then disappears has still been read. So the
  // page starts as 'pending' — which the money CSS treats exactly like 'staff' —
  // and only widens once the answer comes back saying owner. This file is loaded
  // ahead of every page's own script, so the attribute is on the element before
  // any tile is built.
  document.documentElement.setAttribute('data-admin-role', 'pending');

  fetch('/api/admin/whoami?key=' + encodeURIComponent(key))
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (data) {
      // Anything other than a confirmed staff key leaves the page exactly as it
      // was — including a failed request, so a blip can never lock the owner out
      // of her own admin.
      // A failed request resolves to the owner on purpose: this half is
      // presentation, and the server refuses the money either way. Leaving it
      // 'pending' forever would hide the owner's own revenue on a blip.
      var role = data && (data.role === 'staff' || data.role === 'reviewer') ? data.role : 'owner';
      document.documentElement.setAttribute('data-admin-role', role);
      if (role === 'reviewer') {
        if (currentPage() !== REVIEWER_PAGE) {
          location.replace(REVIEWER_PAGE + '?key=' + encodeURIComponent(key));
        }
        return;
      }
      if (role !== 'staff') return;
      if (STAFF_PAGES.indexOf(currentPage()) === -1) refuse();
      else {
        trimNav();
        keepMoneyOut();
      }
    })
    .catch(function () {
      // Same reasoning as above — never strand the owner behind 'pending'.
      document.documentElement.setAttribute('data-admin-role', 'owner');
    });
})();
