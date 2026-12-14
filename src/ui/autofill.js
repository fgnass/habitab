// The logins for a login field (see autofill.ts). This view only shows them:
// the app sees the user's click (and the keys ↑ ↓ ↵ Esc in the page) itself.
const list = document.getElementById('list');
const note = document.getElementById('note');

window.habitab.onAutofill(data => {
  list.textContent = '';
  if (!data) return;
  data.offers.forEach((o, i) => {
    // Logins of other sites (subdomain, port) come last, under their own heading (autofill.ts counts it the same).
    if (o.site && (i === 0 || !data.offers[i - 1].site)) {
      const h = document.createElement('div');
      h.className = 'head';
      h.textContent = 'Other sites';
      list.append(h);
    }
    const row = document.createElement('div');
    row.className = 'row' + (i === data.selected ? ' sel' : '');
    row.setAttribute('role', 'option');
    const user = document.createElement('span');
    user.className = 'user ellipsis' + (o.username ? '' : ' none');
    user.textContent = o.username || 'No username';
    const meta = document.createElement('span');
    meta.className = 'meta ellipsis';
    meta.textContent = [o.site, o.profile].filter(Boolean).join(' · ');
    row.append(user, meta);
    list.append(row);
  });
  note.textContent = data.busy ? 'Confirm with Touch ID…' : 'Passwords from Google Chrome';
});
