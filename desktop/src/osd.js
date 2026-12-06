// "Muted" / "Unmuted" notice text.
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
document.getElementById('t').textContent = new URLSearchParams(location.search).get('t') || '';
