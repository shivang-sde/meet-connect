// The incoming call card: who, what, and the answers.
const q = new URLSearchParams(location.search);
document.documentElement.dataset.theme = q.get('theme') === 'dark' ? 'dark' : 'light';
const id = q.get('id'); const name = q.get('name') || 'Someone'; const title = q.get('title') || '';
const meeting = q.get('kind') === 'meeting'; const video = !!q.get('video'); const control = q.get('kind') === 'control';
const waiting = !!q.get('waiting');   // another call rings / I'm in a meeting or call: no ring, "Busy" instead of Decline
if (waiting) { document.body.classList.add('waiting'); document.getElementById('wait').textContent = `Call waiting${q.get('note') ? ` · ${q.get('note')}` : ''}`; }
document.getElementById('name').textContent = name;
document.getElementById('av').textContent = name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || '?';
document.getElementById('sub').textContent = control ? 'asks to control your screen — they can use your mouse and keyboard' : meeting ? `is calling you into a meeting${title ? ` · ${title}` : ''}` : `${video ? 'Video' : 'Voice'} call — is calling you`;
const btns = document.getElementById('btns');
const add = (label, cls, action) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = label; b.addEventListener('click', () => window.card.choose(id, action)); btns.append(b); };
add(control ? 'No' : waiting ? 'Busy' : 'Decline', 'no', 'decline');
if (control) add('Allow', 'yes', 'allow');
else if (meeting) add(q.get('join') || 'Join', 'yes', 'join');
else { add(video ? 'Voice' : 'Answer', 'yes', 'voice'); if (video) add('Video', 'yes', 'video'); }
