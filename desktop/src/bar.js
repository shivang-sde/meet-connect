// The "being controlled" bar: who + Stop for 3 s, then a small pill at the
// top edge (hover → full again, click the pill → Stop). Light / dark theme.
const q = new URLSearchParams(location.search);
const by = q.get('by') || 'Someone';
document.documentElement.dataset.theme = q.get('theme') === 'dark' ? 'dark' : 'light';
document.getElementById('who').textContent = `${by} is controlling your screen`;
document.title = `${by} is controlling your screen`;
document.getElementById('stop').addEventListener('click', () => window.bar.stop());

let timer = null;
const pill = () => { document.body.classList.add('pill'); window.bar.mode('pill'); };
const full = () => { clearTimeout(timer); document.body.classList.remove('pill'); window.bar.mode('full'); };
const later = (ms) => { clearTimeout(timer); timer = setTimeout(pill, ms); };
later(3000);
const barEl = document.getElementById('bar');
barEl.addEventListener('mouseenter', () => { if (document.body.classList.contains('pill')) full(); clearTimeout(timer); });
barEl.addEventListener('mouseleave', () => later(2000));
barEl.addEventListener('click', (e) => { if (document.body.classList.contains('pill') && !e.target.closest('button')) full(); });
