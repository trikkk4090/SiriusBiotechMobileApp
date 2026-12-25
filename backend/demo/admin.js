'use strict';
const el = id => document.getElementById(id);
const dialog = document.querySelector('dialog');
const form = el('editor');
const field = name => form.elements.namedItem(name);
let kind = 'posts';
let current;
let token = '';

async function api(path, method = 'GET', data) {
  const result = await fetch('/admin/api/' + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: data && JSON.stringify(data),
  });
  if (result.status === 204) return;
  const body = await result.json();
  if (!result.ok) throw new Error(result.status === 401 ? 'Проверьте ключ организатора.' : body.error.message);
  return body;
}

function item(tag, text, cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

async function show(tab) {
  el('status').textContent = '';
  try {
    const records = await api(tab);
    if (!token) return;
    kind = tab;
    el('login').hidden = true;
    el('panel').hidden = el('logout').hidden = false;
    for (const id of ['sessions', 'posts']) el(id).setAttribute('aria-pressed', String(id === tab));
    el('title').textContent = el(tab).textContent + ' · ' + records.length;
    const list = el('list');
    list.replaceChildren();
    if (!records.length) list.append(item('p', 'Здесь пока нет записей. Добавьте первую публикацию.'));
    for (const row of records) {
      const card = item('article', '');
      const bar = item('div', '', 'bar');
      const draft = row.label === 'DRAFT';
      const edit = item('button', 'Изменить', 'plain');
      edit.onclick = () => openEditor(row);
      bar.append(item('span', draft ? 'Черновик' : 'Опубликовано', draft ? 'state draft' : 'state'), edit);
      const details = [row.date, [row.startTime, row.endTime].filter(Boolean).join('–'), row.room,
        row.speakers?.map(s => typeof s === 'string' ? s : s.name).join(', ')].filter(Boolean).join(' · ');
      card.append(bar, item('h3', row.title), item('small', details), item('p', row.description || ''));
      list.append(card);
    }
  } catch (e) { el('status').textContent = e.message; }
}

function openEditor(row = {}) {
  current = row.id;
  form.reset();
  el('error').textContent = '';
  el('delete').hidden = current == null;
  el('caption').textContent = (current == null ? 'Добавить · ' : 'Изменить · ') + el(kind).textContent;
  const program = kind === 'sessions';
  el('speakers').hidden = !program;
  field('startTime').required = field('endTime').required = program;
  for (const name of ['title','description','room','startTime','endTime']) field(name).value = row[name] || '';
  field('date').value = row.date || new Date(Date.now() + 10800000).toISOString().slice(0, 10);
  field('label').value = row.label || 'PUBLISHED';
  field('speakers').value = (row.speakers || []).map(s => typeof s === 'string' ? s :
    [s.name, s.position, s.affiliation, s.role].map(v=>v || '').join(' | ')).join('\n');
  dialog.showModal();
}

async function change(method, data) {
  el('save').disabled = el('delete').disabled = true;
  try {
    await api(kind + (current == null ? '' : '/' + encodeURIComponent(current)), method, data);
    dialog.close();
    await show(kind);
  } catch (e) { el('error').textContent = e.message; }
  finally { el('save').disabled = el('delete').disabled = false; }
}

form.onsubmit = e => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  if (data.startTime && data.endTime && data.endTime <= data.startTime) {
    el('error').textContent = 'Окончание должно быть позже начала.';
    return;
  }
  if (kind === 'sessions') data.speakers = data.speakers.split('\n').flatMap(line => {
    if (!line.includes('|')) return line.split(',').map(s => s.trim()).filter(Boolean);
    const [name,position,affiliation,role] = line.split('|').map(s => s.trim());
    return name ? [{name,position,affiliation,role}] : [];
  });
  else delete data.speakers;
  change(current == null ? 'POST' : 'PUT', data);
};
el('delete').onclick = () => { if (confirm('Удалить запись из приложения?')) change('DELETE'); };
el('cancel').onclick = () => dialog.close();
el('login').onsubmit = e => {
  e.preventDefault();
  token = el('key').value.trim();
  el('key').value = '';
  show('posts');
};
el('logout').onclick = () => {
  token = '';
  el('panel').hidden = el('logout').hidden = true;
  el('login').hidden = false;
  el('list').replaceChildren();
  el('status').textContent = '';
};
el('posts').onclick = () => show('posts');
el('sessions').onclick = () => show('sessions');
el('add').onclick = () => openEditor();
