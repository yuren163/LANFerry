'use strict';

const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createInterface } = require('node:readline');

let port = Number(process.env.LAN_TRANSFER_PORT || 88);
const storage = path.resolve(process.env.LAN_TRANSFER_DIR || path.join(__dirname, 'uploads'));
const homePath = '/transfer/';
const clients = new Set();
const deleting = new Set();
const downloads = new Map();
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const itemId = new RegExp(`^${uuid}$`);
const downloadPath = new RegExp(`^/files/(${uuid})$`);
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/transfer', ['index.html', 'text/html; charset=utf-8']],
  [homePath, ['index.html', 'text/html; charset=utf-8']],
  ['/cgi-bin/luci', ['index.html', 'text/html; charset=utf-8']],
  ['/cgi-bin/luci/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

function interfaces() {
  return Object.entries(os.networkInterfaces()).flatMap(([label, addresses]) =>
    addresses.filter(({ family, internal }) => family === 'IPv4' && !internal)
      .map(({ address }) => ({ label, address, url: `http://${address}:${port}${homePath}` })));
}

function localAddresses() {
  return interfaces().filter(({ address }) => !address.startsWith('169.254.'))
    .sort((a, b) => a.label.localeCompare(b.label) || a.address.localeCompare(b.address));
}

function log(message) {
  console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);
}

function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    function onError(error) {
      server.removeListener('listening', onListening);
      reject(error);
    }
    function onListening() {
      server.removeListener('error', onError);
      resolve();
    }
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

async function bindServer(server) {
  if (!process.argv.includes('--prompt-port')) {
    if (!validPort(port)) throw new Error('端口号无效，请输入 1 至 65535 的整数。');
    await listen(server);
    return true;
  }

  const defaultPort = validPort(port) ? port : 88;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const lines = terminal[Symbol.asyncIterator]();
  try {
    while (true) {
      terminal.setPrompt(`请输入端口号（直接回车使用 ${defaultPort}）：`);
      terminal.prompt();
      const answer = await lines.next();
      if (answer.done) return false;
      const value = answer.value.trim() || String(defaultPort);
      port = Number(value);
      if (!/^\d+$/.test(value) || !validPort(port)) {
        console.log('端口号无效，请输入 1 至 65535 的整数。');
        continue;
      }
      try {
        await listen(server);
        return true;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
        console.log(error.code === 'EADDRINUSE'
          ? `端口 ${port} 已被占用，请换一个端口。`
          : `无法绑定端口 ${port}，请换一个端口。`);
      }
    }
  } finally {
    terminal.close();
  }
}

function announceAddresses(addresses) {
  if (!addresses.length) log('当前没有可用的局域网 IPv4 地址');
  for (const { label, url } of addresses) log(`${label}  ${url}`);
}

function notifyClients(event) {
  for (const client of clients) client.write(`event: ${event}\ndata: updated\n\n`);
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function requestPath(target, host) {
  if (target.startsWith('/')) return target.split('?')[0];
  try {
    const url = new URL(target);
    if (url.protocol === 'http:' && !url.username && !url.password &&
        url.host === new URL(`http://${host}`).host) {
      return url.pathname;
    }
  } catch {
    // Invalid request targets are rejected by the caller.
  }
  return null;
}

function metadata(id) {
  return fs.readFile(path.join(storage, id, 'meta.json'), 'utf8').then(JSON.parse);
}

async function deleteFile(req, res, id) {
  if (req.headers['x-lan-transfer'] !== 'delete') {
    return json(res, 400, { error: '缺少删除标识' });
  }
  if (deleting.has(id) || downloads.has(id)) {
    return json(res, 409, { error: '文件正在下载或删除，请稍后重试' });
  }

  deleting.add(id);
  try {
    const file = await metadata(id);
    const directory = path.join(storage, id);
    const removed = path.join(storage, `.deleted-${id}`);
    await fs.rename(directory, removed);
    try {
      await fs.unlink(path.join(removed, 'file'));
    } catch (error) {
      await fs.rename(removed, directory);
      throw error;
    }
    // The actual file is gone. Clean up the small metadata directory as well.
    await fs.rm(removed, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
      log(`文件已删除，清理剩余信息失败 ${JSON.stringify(file.name)} ${error.code}`);
    });
    log(`删除文件 ${JSON.stringify(file.name)}（${file.size} 字节，${req.socket.remoteAddress}）`);
    res.writeHead(204);
    res.end();
    notifyClients('files');
  } finally {
    deleting.delete(id);
  }
}

async function upload(req, res) {
  let name;
  try {
    name = decodeURIComponent(req.headers['x-file-name'] || '');
  } catch {
    return json(res, 400, { error: '文件名编码无效' });
  }
  const length = req.headers['content-length'];
  const size = Number(length);
  if (req.headers['x-lan-transfer'] !== 'upload' || !name.trim() ||
      name.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(name)) {
    return json(res, 400, { error: '文件名无效或缺少上传标识' });
  }
  if (!/^\d+$/.test(length || '') || !Number.isSafeInteger(size)) {
    return json(res, 411, { error: '缺少有效的文件大小' });
  }

  const id = randomUUID();
  const pending = path.join(storage, `.pending-${id}`);
  const meta = { id, name, size, uploadedAt: new Date().toISOString() };
  const transfer = `${JSON.stringify(name)}（${size} 字节，${req.socket.remoteAddress}）`;
  await fs.mkdir(pending);
  log(`开始上传 ${transfer}`);
  try {
    await pipeline(req, createWriteStream(path.join(pending, 'file'), { flags: 'wx' }));
    await fs.writeFile(path.join(pending, 'meta.json'), JSON.stringify(meta), 'utf8');
    await fs.rename(pending, path.join(storage, id));
  } catch (error) {
    log(`上传中断 ${transfer}`);
    await fs.rm(pending, { recursive: true, force: true });
    throw error;
  }
  json(res, 201, meta);
  log(`上传完成 ${transfer}`);
  notifyClients('files');
}

async function serve(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  const host = req.headers.host?.toLowerCase();
  const allowed = ['localhost', '127.0.0.1', os.hostname().toLowerCase(), ...interfaces().map(({ address }) => address)];
  if (!allowed.some(address => host === `${address}:${port}` || (port === 80 && host === address))) {
    return json(res, 403, { error: '请使用本机或局域网地址访问' });
  }

  const pathname = requestPath(req.url, host);
  if (pathname === null) {
    log(`请求地址无效 ${req.socket.remoteAddress} ${req.method}`);
    return json(res, 400, { error: '请求地址无效，请使用局域网访问地址' });
  }
  if (req.method === 'GET' && pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  const asset = assets.get(pathname);
  if ((req.method === 'GET' || req.method === 'HEAD') && asset) {
    const [filename, type] = asset;
    const content = await fs.readFile(path.join(__dirname, 'public', filename));
    res.writeHead(200, { 'Content-Type': type });
    if (filename === 'index.html') log(`访问首页 ${req.socket.remoteAddress} ${req.method} ${JSON.stringify(pathname)}`);
    return res.end(req.method === 'HEAD' ? undefined : content);
  }
  if (req.method === 'GET' && pathname === '/api/info') {
    return json(res, 200, localAddresses().map(({ label, url }) => ({ label, url })));
  }
  if (req.method === 'GET' && pathname === '/api/files') {
    const ids = (await fs.readdir(storage)).filter(id => itemId.test(id));
    const files = [];
    for (let i = 0; i < ids.length; i += 32) {
      const batch = await Promise.all(ids.slice(i, i + 32).map(id => metadata(id).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      })));
      files.push(...batch.filter(Boolean));
    }
    files.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    return json(res, 200, files);
  }
  if (req.method === 'POST' && pathname === '/api/files') return upload(req, res);
  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('retry: 3000\n\n');
    clients.add(res);
    const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 25000);
    res.once('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
    return;
  }
  const match = downloadPath.exec(pathname);
  if (req.method === 'DELETE' && match) return deleteFile(req, res, match[1]);
  if (req.method === 'GET' && match) {
    const id = match[1];
    if (deleting.has(id)) return json(res, 409, { error: '文件正在删除' });
    downloads.set(id, (downloads.get(id) || 0) + 1);
    try {
      const file = await metadata(id);
      const encoded = encodeURIComponent(file.name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
        'Content-Length': file.size,
      });
      const transfer = `${JSON.stringify(file.name)}（${file.size} 字节，${req.socket.remoteAddress}）`;
      log(`开始下载 ${transfer}`);
      try {
        await pipeline(createReadStream(path.join(storage, id, 'file')), res);
        log(`下载完成 ${transfer}`);
      } catch (error) {
        log(`下载中断 ${transfer}`);
        throw error;
      }
    } finally {
      const count = downloads.get(id) - 1;
      if (count) downloads.set(id, count);
      else downloads.delete(id);
    }
    return;
  }
  log(`未找到请求 ${req.socket.remoteAddress} ${req.method} ${JSON.stringify(pathname)}`);
  if (req.method === 'GET' && req.headers.accept?.includes('text/html') &&
      !pathname.startsWith('/api/') && !pathname.startsWith('/files/')) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>局域网快传</title><h1>找不到请求的内容</h1><p><a href="${homePath}">返回局域网快传首页</a></p></html>`);
  }
  return json(res, 404, { error: '找不到请求的内容' });
}

async function start() {
  await fs.mkdir(storage, { recursive: true });
  for (const name of await fs.readdir(storage)) {
    if (name.startsWith('.deleted-') && itemId.test(name.slice('.deleted-'.length))) {
      await fs.rm(path.join(storage, name), { recursive: true, force: true, maxRetries: 3 }).catch(error => {
        log(`清理已删除的文件失败 ${name} ${error.code}`);
      });
    }
  }
  const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
    serve(req, res).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ECONNRESET' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(error);
      if (!res.headersSent && !res.destroyed) {
        return json(res, error.code === 'ENOENT' ? 404 : 500, {
          error: error.code === 'ENOENT' ? '找不到该文件' : '服务器处理失败',
        });
      }
      if (!res.writableEnded) res.destroy();
    });
  });
  server.setTimeout(120000, socket => socket.destroy());
  if (!await bindServer(server)) return;
  server.on('error', error => {
    console.error(`服务异常：${error.message}`);
    process.exitCode = 1;
  });
  log(`服务运行中 · 本机 http://127.0.0.1:${port}${homePath}`);
  log(`文件存储目录 ${storage}`);
  const addresses = localAddresses();
  announceAddresses(addresses);
  log('保持此窗口打开。按 Ctrl+C 停止服务。');

  let lastAddresses = JSON.stringify(addresses);
  setInterval(() => {
    const current = localAddresses();
    const snapshot = JSON.stringify(current);
    if (snapshot === lastAddresses) return;
    lastAddresses = snapshot;
    log('检测到网卡地址变化');
    announceAddresses(current);
    notifyClients('addresses');
  }, 3000).unref();
}

start().catch(error => {
  console.error(error.code === 'EADDRINUSE'
    ? `启动失败：端口 ${port} 已被占用。请先关闭正在运行的服务窗口。`
    : `启动失败：${error.message}`);
  process.exitCode = 1;
});
