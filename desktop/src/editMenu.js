// Right-click in a text box or on selected text. Electron has no menu of its own: spell-check
// underlines a word but offers no way to fix it, and there's no Cut / Copy / Paste.
const { Menu } = require('electron');

const MAX_SUGGESTIONS = 6;

function template(wc, p) {
  const out = [];
  if (p.misspelledWord) {
    const ideas = (p.dictionarySuggestions || []).slice(0, MAX_SUGGESTIONS);
    for (const word of ideas) out.push({ label: word, click: () => wc.replaceMisspelling(word) });
    if (!ideas.length) out.push({ label: 'No spelling suggestions', enabled: false });
    out.push({ label: `Add “${p.misspelledWord}” to dictionary`, click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
    out.push({ type: 'separator' });
  }
  const can = p.editFlags || {};
  if (p.isEditable) out.push({ label: 'Cut', role: 'cut', enabled: !!can.canCut });
  out.push({ label: 'Copy', role: 'copy', enabled: !!can.canCopy });
  if (p.isEditable) {
    out.push({ label: 'Paste', role: 'paste', enabled: !!can.canPaste });
    out.push({ type: 'separator' }, { label: 'Select all', role: 'selectAll' });
  }
  return out;
}

// every window and embedded app of this process
function install(app) {
  app.on('web-contents-created', (_e, wc) => {
    wc.on('context-menu', (_ev, p) => {
      if (!p.isEditable && !p.selectionText) return;   // links, pictures: as before
      Menu.buildFromTemplate(template(wc, p)).popup();
    });
  });
}

module.exports = { install, template };
