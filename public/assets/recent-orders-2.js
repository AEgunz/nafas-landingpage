/* Petites notifications des vraies commandes de la boutique, avec leur vraie date.
   Utilisé par /mugs ; /hizam garde recent-orders-1.js. La liste tourne en boucle, même avec une seule commande. Fichier gardé un an en cache : changer son nom à chaque modification. */
(function () {
  var SOLD = {
    ar: { who: function (n, c) { return (n || 'كليان') + ' من ' + c; }, what: 'طلب من ShriShop · ', now: 'قبل شوية', today: 'اليوم', yesterday: 'البارح',
      day: function (d, m) { return 'نهار ' + d + ' ' + ['يناير', 'فبراير', 'مارس', 'أبريل', 'ماي', 'يونيو', 'يوليوز', 'غشت', 'شتنبر', 'أكتوبر', 'نونبر', 'دجنبر'][m]; } },
    fr: { who: function (n, c) { return (n || 'Un client') + ', ' + c; }, what: 'Commande chez ShriShop · ', now: "À l'instant", today: "Aujourd'hui", yesterday: 'Hier',
      day: function (d, m) { return 'Le ' + d + ' ' + ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'][m]; } }
  };
  function lang() { return document.documentElement.lang === 'fr' ? 'fr' : 'ar'; }
  function soldWhen(w) { var p = w.split('-'); return p.length === 3 ? SOLD[lang()].day(Number(p[2]), Number(p[1]) - 1) : SOLD[lang()][w]; }

  var css = document.createElement('style');
  css.textContent = [".sold { position: fixed; z-index: 30; top: 14px; inset-inline: 14px; max-width: 350px; margin-inline: auto; display: flex; align-items: center; gap: 12px; padding: 10px 14px; border: 0; border-radius: 18px; background: #fff; color: #1d1420; font: inherit; text-align: start; box-shadow: 0 12px 34px rgba(61,16,41,.2); opacity: 0; transform: translateY(-130%); visibility: hidden; transition: transform .45s cubic-bezier(.2,.8,.3,1), opacity .3s, visibility 0s .45s; }",".sold.on { opacity: 1; transform: none; visibility: visible; transition-delay: 0s; }",".sold svg { flex: none; width: 36px; height: 36px; padding: 8px; border-radius: 50%; background: #0f7a43; fill: none; stroke: #fff; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; }",".sold b, .sold small { display: block; line-height: 1.45; }",".sold b { font-size: 15px; font-weight: 700; } .sold small { font-size: 13px; color: #6b5a66; }"].join('\n');
  document.head.appendChild(css);
  var box = document.createElement('button'), order = document.getElementById('order'), done = document.getElementById('done');
  box.type = 'button'; box.className = 'sold'; box.tabIndex = -1; box.setAttribute('aria-hidden', 'true');
  box.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 12.5l5.5 5.5L20 7"/></svg><span><b></b><small></small></span>';
  document.body.appendChild(box);
  function hide() { box.classList.remove('on'); }

  function start(list) {
    var i = 0, off = false, ordering = false;
    if (!list.length) return;
    // Rien pendant que le client remplit le formulaire
    if (order && 'IntersectionObserver' in window) new IntersectionObserver(function (e) { ordering = e[e.length - 1].isIntersecting; if (ordering) hide(); }).observe(order);
    box.addEventListener('click', function () { off = true; hide(); });
    (function next(wait) {
      setTimeout(function () {
        if (off) return;
        if (ordering || document.hidden || (done && done.open)) return next(2000);
        var o = list[i++ % list.length];
        box.querySelector('b').textContent = SOLD[lang()].who(o.name, o.city[lang()]);
        box.querySelector('small').textContent = SOLD[lang()].what + soldWhen(o.when);
        box.classList.add('on');
        setTimeout(hide, 5000);
        next(12000);
      }, wait);
    })(2500);
  }
  fetch('/api/recent-orders').then(function (r) { return r.json(); }).then(function (d) { start(d.orders || []); }).catch(function () {});
})();
