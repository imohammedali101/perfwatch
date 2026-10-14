document.getElementById('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('err');
  err.hidden = true;
  const res = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: document.getElementById('token').value.trim() }) });
  if (res.ok) { location.href = '/'; return; }
  const data = await res.json().catch(() => ({}));
  err.textContent = data.error || 'Sign in failed.';
  err.hidden = false;
});
