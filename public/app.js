'use strict';

const byId = id => document.getElementById(id);
const drop = byId('drop');
const input = byId('file-input');
const list = byId('file-list');
const addressSelect = byId('addresses');
const copy = byId('copy');
const refreshAddresses = byId('refresh-addresses');
const refresh = byId('refresh');
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const sizeFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const queue = [];
const deletingFiles = new Set();
let uploading = false;
let latestRefresh = 0;
let latestAddressRefresh = 0;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function sizeLabel(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${sizeFormat.format(bytes)} ${units[unit]}`;
}

async function read(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function setConnection(online) {
  byId('connection').textContent = online ? '服务已连接' : '连接已断开';
  byId('indicator').classList.toggle('online', online);
}

async function loadAddresses() {
  const request = ++latestAddressRefresh;
  refreshAddresses.disabled = true;
  try {
    const addresses = await read('/api/info');
    if (request !== latestAddressRefresh) return;
    const preferred = addresses.find(({ url }) => new URL(url).origin === location.origin) ||
      addresses.find(({ url }) => url === addressSelect.value) ||
      addresses.find(({ label }) => /wi-fi|wlan|无线/i.test(label)) || addresses[0];
    addressSelect.replaceChildren();
    for (const { label, url } of addresses) {
      const address = new URL(url);
      const option = new Option(`${label} · ${address.host}${address.pathname}`, url);
      addressSelect.add(option);
    }
    if (preferred) addressSelect.value = preferred.url;
    else addressSelect.add(new Option('暂无局域网地址'));
    addressSelect.disabled = !preferred;
    copy.disabled = !preferred;
  } catch {
    if (request !== latestAddressRefresh) return;
    addressSelect.replaceChildren(new Option('地址获取失败'));
    addressSelect.disabled = true;
    copy.disabled = true;
  } finally {
    if (request === latestAddressRefresh) refreshAddresses.disabled = false;
  }
}

refreshAddresses.addEventListener('click', loadAddresses);
window.addEventListener('online', loadAddresses);

copy.addEventListener('click', async () => {
  const url = addressSelect.value;
  const field = element('textarea', 'sr-only');
  field.value = url;
  field.readOnly = true;
  document.body.append(field);
  let copied = false;
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(url);
      copied = true;
    } else {
      field.select();
      copied = document.execCommand('copy');
    }
  } catch {
    copied = false;
  } finally {
    field.remove();
    copy.focus();
  }
  if (!copied) {
    window.prompt('复制此地址', url);
    return;
  }
  copy.textContent = '已复制';
  byId('copy-status').textContent = '局域网地址已复制';
  setTimeout(() => { copy.textContent = '复制地址'; }, 1600);
});

function renderFiles(files, error = false) {
  list.replaceChildren(...files.map(file => {
    const row = element('li', 'file-row');
    const name = element('span', 'file-name', file.name);
    const size = element('span', '', sizeLabel(file.size));
    const time = element('time', '', dateFormat.format(new Date(file.uploadedAt)));
    time.dateTime = file.uploadedAt;
    const download = element('a', 'download', '下载');
    download.href = `/files/${encodeURIComponent(file.id)}`;
    download.setAttribute('aria-label', `下载 ${file.name}`);
    const remove = element('button', 'delete-file', deletingFiles.has(file.id) ? '删除中' : '删除');
    remove.type = 'button';
    remove.disabled = deletingFiles.has(file.id);
    remove.setAttribute('aria-label', `删除 ${file.name}`);
    remove.addEventListener('click', () => deleteFile(file, remove));
    const actions = element('div', 'file-actions');
    actions.append(download, remove);
    row.append(name, size, time, actions);
    return row;
  }));
  list.hidden = !files.length;
  byId('count').hidden = error;
  byId('count').textContent = `${files.length} 个`;
  byId('placeholder').hidden = files.length > 0;
  byId('placeholder-title').textContent = error ? '文件列表加载失败' : '暂无共享文件';
  byId('placeholder-note').textContent = error ? '请检查连接后点击刷新。' : '上传完成的文件会显示在这里。';
}

function fileNotice(message, error = false) {
  const notice = byId('file-notice');
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = !message;
}

async function deleteFile(file, button) {
  if (deletingFiles.has(file.id) || !window.confirm(`确认删除「${file.name}」？文件将从服务端永久删除。`)) return;
  deletingFiles.add(file.id);
  button.disabled = true;
  button.textContent = '删除中';
  fileNotice('');
  try {
    const response = await fetch(`/files/${encodeURIComponent(file.id)}`, {
      method: 'DELETE', headers: { 'X-LAN-Transfer': 'delete' },
    });
    if (response.status !== 204) {
      const result = await response.json().catch(() => ({}));
      if (response.status !== 404 || result.error !== '找不到该文件') throw new Error(result.error || '删除失败');
    }
    fileNotice(`已删除 ${file.name}`);
  } catch (error) {
    fileNotice(error.message || '删除失败，请重试。', true);
  } finally {
    deletingFiles.delete(file.id);
    await loadFiles();
  }
}

async function loadFiles() {
  const request = ++latestRefresh;
  refresh.disabled = true;
  try {
    const files = await read('/api/files');
    if (request === latestRefresh) renderFiles(files);
  } catch {
    if (request === latestRefresh) renderFiles([], true);
  } finally {
    if (request === latestRefresh) refresh.disabled = false;
  }
}

function uploadFile(file, progress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files');
    xhr.setRequestHeader('X-LAN-Transfer', 'upload');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', event => {
      if (event.lengthComputable) progress(event.total ? Math.round(event.loaded / event.total * 100) : 100);
    });
    xhr.addEventListener('load', () => {
      if (xhr.status === 201) resolve();
      else reject(new Error(xhr.response?.error || '上传失败'));
    });
    xhr.addEventListener('error', () => reject(new Error('连接中断或服务器无法保存文件')));
    xhr.send(file);
  });
}

async function runQueue() {
  if (uploading) return;
  uploading = true;
  while (queue.length) {
    const { file, meter, status } = queue.shift();
    status.textContent = '上传中';
    try {
      await uploadFile(file, percent => { meter.value = percent; });
      meter.value = 100;
      status.textContent = '上传完成';
      loadFiles();
    } catch (error) {
      status.textContent = error.message;
      meter.hidden = true;
    }
  }
  uploading = false;
}

function enqueue(files) {
  const uploads = byId('uploads');
  if (!files.length) return;
  if (!uploading) uploads.replaceChildren();
  uploads.hidden = false;
  for (const file of files) {
    const row = element('li', 'upload-row');
    const meter = element('progress');
    meter.max = 100;
    meter.value = 0;
    meter.setAttribute('aria-label', `${file.name} 上传进度`);
    const status = element('span', '', '等待上传');
    status.setAttribute('role', 'status');
    row.append(element('span', 'file-name', file.name), meter, status);
    uploads.append(row);
    queue.push({ file, meter, status });
  }
  runQueue();
}

byId('choose').addEventListener('click', () => input.click());
input.addEventListener('change', () => {
  enqueue(input.files);
  input.value = '';
});
for (const event of ['dragenter', 'dragover']) {
  drop.addEventListener(event, e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    drop.classList.add('dragging');
  });
}
drop.addEventListener('dragleave', event => {
  if (!drop.contains(event.relatedTarget)) drop.classList.remove('dragging');
});
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.classList.remove('dragging');
  enqueue(event.dataTransfer.files);
});
for (const type of ['dragover', 'drop']) {
  document.addEventListener(type, event => {
    if (event.dataTransfer.types.includes('Files')) event.preventDefault();
  });
}

if (location.pathname === '/cgi-bin/luci/' || location.pathname === '/cgi-bin/luci') {
  history.replaceState(null, '', `/transfer/${location.hash}`);
}
refresh.addEventListener('click', loadFiles);
const updates = new EventSource('/api/events');
updates.addEventListener('open', () => {
  setConnection(true);
  loadAddresses();
  loadFiles();
});
updates.addEventListener('files', loadFiles);
updates.addEventListener('addresses', loadAddresses);
updates.addEventListener('error', () => setConnection(false));
loadAddresses();
loadFiles();
