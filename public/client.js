'use strict';

const get = id => document.getElementById(id);
const login = get('login');
const workspace = get('workspace');
const key = get('key');
const picker = get('picker');
const search = get('search-name');
const rows = get('rows');
const empty = get('empty');
const notice = get('notice');
const networkError = '서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.';
const byName = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });
const dateFormat = new Intl.DateTimeFormat('ko-KR', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

let files = [];
let maxUploadBytes = 0;
let sort = 'mtime';
let direction = -1;
let transfer;
let noticeTimer;
let revision = 0;

function notify(message, error = false) {
  clearTimeout(noticeTimer);
  notice.querySelector('span').textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 9000 : 4500);
}

notice.querySelector('button').onclick = () => { notice.hidden = true; };

function reveal(visible) {
  key.type = visible ? 'text' : 'password';
  get('reveal').setAttribute('aria-label', visible ? '접근 키 숨기기' : '접근 키 표시');
  get('reveal').querySelector('use').setAttribute('href', visible ? '#eye-off' : '#eye');
}

get('reveal').onclick = () => reveal(key.type === 'password');

function showLogin(message = '') {
  revision++;
  workspace.hidden = true;
  notice.hidden = true;
  notice.querySelector('span').textContent = '';
  files = [];
  rows.replaceChildren();
  maxUploadBytes = 0;
  get('select').disabled = true;
  search.value = '';
  key.value = '';
  reveal(false);
  get('login-error').textContent = message;
  login.hidden = false;
  key.focus();
}

function checkSession(status) {
  if (status === 401 && !workspace.hidden) showLogin('로그인이 만료되었습니다. 다시 로그인해 주세요.');
}

async function request(path, options) {
  const response = await fetch(path, options).catch(() => { throw new Error(networkError); });
  checkSession(response.status);
  if (response.status === 204) return;
  if (options?.method === 'HEAD') {
    if (response.status === 404) throw new Error('파일을 찾을 수 없습니다. 목록을 새로고침해 주세요.');
    if (!response.ok) throw new Error('파일을 다운로드할 수 없습니다.');
    return;
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}

get('login-form').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('[type=submit]');
  button.disabled = true;
  get('login-error').textContent = '';
  try {
    await request('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: key.value }),
    });
    key.value = '';
    await refresh();
  } catch (error) {
    get('login-error').textContent = error.message;
    key.focus();
  } finally {
    button.disabled = false;
  }
};

get('logout').onclick = async () => {
  try {
    await request('/api/session', { method: 'DELETE' });
    showLogin();
  } catch (error) {
    notify(error.message, true);
  }
};

function formatSize(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    index++;
    bytes /= 1024;
  }
  return Number(bytes.toFixed(1)) + ' ' + units[index];
}

const categories = {
  pdf: ['PDF'], sheet: ['XLS', 'XLSX', 'CSV', 'ODS'],
  doc: ['DOC', 'DOCX', 'TXT', 'HWP', 'HWPX', 'MD', 'ODT'],
  slides: ['PPT', 'PPTX', 'KEY'], image: ['JPG', 'JPEG', 'PNG', 'GIF', 'SVG', 'WEBP'],
  zip: ['ZIP', 'RAR', '7Z', 'TAR', 'GZ'], media: ['MOV', 'MP4', 'AVI', 'MP3', 'WAV'],
};

async function download(name) {
  const url = '/api/files/' + encodeURIComponent(name);
  try {
    // 확인 후 브라우저의 기본 다운로드를 사용해 큰 파일을 JS 메모리에 쌓지 않는다.
    await request(url, { method: 'HEAD' });
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
  } catch (error) {
    notify(error.message, true);
  }
}

function fileRow(file) {
  const row = get('row').content.cloneNode(true);
  const label = row.querySelector('bdi');
  label.textContent = file.name;
  label.title = file.name;
  const type = row.querySelector('.type');
  const ext = file.name.match(/\.([a-z0-9]{1,4})$/i)?.[1].toUpperCase();
  const group = Object.keys(categories).find(group => categories[group].includes(ext));
  if (group) type.classList.add(group);
  type.textContent = ext || 'FILE';
  row.querySelector('.size').textContent = formatSize(file.size);
  row.querySelector('.date').textContent = dateFormat.format(new Date(file.mtime));
  const button = row.querySelector('button');
  button.setAttribute('aria-label', file.name + ' 다운로드');
  button.title = '다운로드';
  button.onclick = () => download(file.name);
  return row;
}

function render() {
  const query = search.value.trim().normalize().toLowerCase();
  const matches = files.filter(file => file.name.normalize().toLowerCase().includes(query));
  matches.sort((a, b) => {
    const order = sort === 'size' ? a.size - b.size
      : sort === 'mtime' ? a.mtime.localeCompare(b.mtime)
      : byName.compare(a.name, b.name);
    return order * direction || byName.compare(a.name, b.name);
  });
  get('count').textContent = query ? matches.length + ' / ' + files.length : files.length;
  const fragment = document.createDocumentFragment();
  for (const file of matches) fragment.append(fileRow(file));
  rows.replaceChildren(fragment);
  empty.hidden = matches.length > 0;
  empty.textContent = query ? '검색 결과가 없습니다.' : '아직 공유된 파일이 없습니다. 첫 파일을 올려 보세요.';
}

search.oninput = render;
for (const button of document.querySelectorAll('[data-sort]')) {
  button.onclick = () => {
    const field = button.dataset.sort;
    direction = field === sort ? -direction : field === 'name' ? 1 : -1;
    sort = field;
    document.querySelector('[aria-sort]').removeAttribute('aria-sort');
    button.parentElement.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
    render();
  };
}

async function refresh() {
  const current = ++revision;
  login.hidden = true;
  workspace.hidden = false;
  get('refresh').disabled = true;
  if (!rows.children.length) {
    empty.hidden = false;
    empty.textContent = '파일 목록을 불러오는 중입니다.';
  }
  try {
    const result = await request('/api/files');
    if (current !== revision) return;
    files = result.files;
    maxUploadBytes = result.maxUploadBytes;
    get('limits').textContent = '파일당 최대 ' + formatSize(maxUploadBytes) + ' · 같은 이름의 파일은 덮어쓰지 않습니다.';
    get('select').disabled = false;
    render();
  } catch (error) {
    if (current !== revision) return;
    if (rows.children.length) notify(error.message, true);
    else empty.textContent = error.message;
  } finally {
    if (current === revision) get('refresh').disabled = false;
  }
}

get('refresh').onclick = refresh;
get('select').onclick = () => picker.click();
get('cancel').onclick = () => transfer?.abort();

function sendFile(file, index, total) {
  get('upload-name').textContent = file.name;
  const progress = document.querySelector('progress');
  const status = get('upload-status');
  const label = total > 1 ? index + ' / ' + total + ' · ' : '';
  progress.value = 0;
  status.textContent = label + '업로드 중…';
  return new Promise((resolve, reject) => {
    const body = new FormData();
    body.append('file', file);
    transfer = new XMLHttpRequest();
    transfer.open('POST', '/api/files');
    transfer.responseType = 'json';
    transfer.upload.onprogress = event => {
      if (!event.lengthComputable) return;
      progress.value = Math.floor(100 * event.loaded / event.total);
      status.textContent = label + (progress.value === 100 ? '저장 중…' : progress.value + '% 업로드 중');
    };
    transfer.onload = () => {
      checkSession(transfer.status);
      if (transfer.status === 201) resolve();
      else reject(new Error(transfer.response?.message ?? networkError));
    };
    transfer.onerror = () => reject(new Error(networkError));
    transfer.onabort = () => reject(new Error('전송을 취소했습니다.'));
    transfer.send(body);
  });
}

function showTransfer(active) {
  get('drop-text').hidden = get('select').hidden = get('logout').disabled = active;
  get('transfer').hidden = get('cancel').hidden = !active;
  if (!active) get('upload-name').textContent = '';
}

async function upload(selected) {
  if (!selected.length || transfer || !maxUploadBytes) return;
  showTransfer(true);
  let saved = 0;
  let failure;
  try {
    for (const file of selected) {
      if (file.size > maxUploadBytes) throw new Error('파일당 최대 ' + formatSize(maxUploadBytes) + '까지 올릴 수 있습니다.');
      await sendFile(file, saved + 1, selected.length);
      saved++;
    }
  } catch (error) {
    failure = selected[saved].name + ' · ' + error.message;
    const rest = selected.length - saved - 1;
    if (rest) failure += ' 나머지 ' + rest + '개 파일은 전송하지 않았습니다.';
  } finally {
    transfer = undefined;
    showTransfer(false);
  }
  if (workspace.hidden) return;
  const summary = saved ? saved + '개 파일을 올렸습니다. ' : '';
  notify(summary + (failure || ''), !!failure);
  if (saved) search.value = '';
  await refresh();
}

picker.onchange = () => {
  const selected = [...picker.files];
  picker.value = '';
  upload(selected);
};

const zone = get('upload');
document.addEventListener('dragover', event => {
  event.preventDefault();
  if (!workspace.hidden && !transfer) zone.classList.add('drag');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) zone.classList.remove('drag');
});
document.addEventListener('drop', event => {
  event.preventDefault();
  zone.classList.remove('drag');
  if (!workspace.hidden) upload([...event.dataTransfer.files]);
});

request('/api/session')
  .then(session => session.authenticated ? refresh() : showLogin())
  .catch(error => showLogin(error.message));
