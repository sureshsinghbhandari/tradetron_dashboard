/* Sign-in page at /u/<name>/: it asks only for the password, the address says whose page it is. */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var m = /^\/u\/([^/]+)\//.exec(location.pathname);
  var user = m ? decodeURIComponent(m[1]) : '';

  if (user) {
    $('username').value = user;
    $('lead').innerHTML = 'Password for <b></b>';
    $('lead').querySelector('b').textContent = user;
    $('form').hidden = false;
    $('hint').hidden = false;
    $('password').focus();
  }

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    var msg = $('msg');
    msg.className = 'msg';
    msg.textContent = 'Signing in…';
    $('submit').disabled = true;
    fetch('api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value, remember: $('remember').checked }),
    })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) { return { status: r.status, body: body }; });
      })
      .then(function (res) {
        if (res.status === 200 && res.body.success) {
          location.replace(res.body.data.page);
          return;
        }
        msg.className = 'msg bad';
        msg.textContent = (res.body && res.body.error) || 'Could not sign in (HTTP ' + res.status + ').';
        $('password').select();
      })
      .catch(function () {
        msg.className = 'msg bad';
        msg.textContent = 'The dashboard does not answer. Is it running?';
      })
      .then(function () { $('submit').disabled = false; });
  });
})();
