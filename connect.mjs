// Popup pane: pairs this Herdr with a PA Cafe. Shows a code, opens the cafe in the browser, and waits for the barista
// to approve it there. The cafe sends back the source address and signing key encrypted to a key made here.
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ORIGIN, deviceKey, openHandover, readConnection, revokeConnection, saveConnection, validateConnectionUrl } from './link.mjs';

const zh = /^zh/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '');
const say = (en, tw) => zh ? tw : en;
const bold = text => process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const USER_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const SHELL_META_OR_WHITESPACE = /[\s&|^<>`"';\\]/;

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function hasUnsafeUrlChars(value) {
  if (SHELL_META_OR_WHITESPACE.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isAllowedScheme(url) {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

export function validateOrigin(input) {
  if (input instanceof URL) return validateOrigin(input.href);
  if (typeof input !== 'string' || !input || hasUnsafeUrlChars(input)) throw new Error('Invalid cafe origin');
  const trimmed = input.replace(/\/+$/, '');
  if (!trimmed) throw new Error('Invalid cafe origin');
  let url;
  try { url = new URL(trimmed); } catch { throw new Error('Invalid cafe origin'); }
  if (!isAllowedScheme(url) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid cafe origin');
  }
  return url;
}

export function validateVerificationUrl(rawUrl, originInput, userCode) {
  const baseOrigin = validateOrigin(originInput);
  let parsed;
  if (rawUrl == null || rawUrl === '') {
    if (typeof userCode !== 'string' || !USER_CODE_PATTERN.test(userCode)) {
      throw new Error('Invalid verification URL');
    }
    parsed = new URL(`/?herdr=${userCode}`, baseOrigin);
  } else {
    if (typeof rawUrl !== 'string' || hasUnsafeUrlChars(rawUrl)) {
      throw new Error('Invalid verification URL');
    }
    try { parsed = new URL(rawUrl, baseOrigin); } catch { throw new Error('Invalid verification URL'); }
  }
  if (!isAllowedScheme(parsed) || parsed.origin !== baseOrigin.origin || parsed.username || parsed.password || hasUnsafeUrlChars(parsed.href)) {
    throw new Error('Invalid verification URL');
  }
  return parsed.href;
}

export function browserLaunchCommand(url, platform = process.platform) {
  const raw = url instanceof URL ? url.href : url;
  if (typeof raw !== 'string' || !raw || hasUnsafeUrlChars(raw)) throw new Error('Invalid browser URL');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('Invalid browser URL'); }
  if (!isAllowedScheme(parsed) || parsed.username || parsed.password || hasUnsafeUrlChars(parsed.href)) {
    throw new Error('Invalid browser URL');
  }
  const href = parsed.href;
  if (platform === 'darwin') return ['open', [href]];
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', href]];
  return ['xdg-open', [href]];
}

export function openBrowser(url, { env = process.env, platform = process.platform, runner = execFile } = {}) {
  if (env.PACAFE_NO_BROWSER) return false;
  const [command, args] = browserLaunchCommand(url, platform);
  runner(command, args, { shell: false }, () => undefined);
  return true;
}

function notify(title, body) {
  execFile(process.env.HERDR_BIN_PATH ?? 'herdr', ['notification', 'show', title, '--body', body, '--sound', 'done'], () => undefined);
}

async function post(origin, path, body) {
  const response = await fetch(`${origin}${path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const data = await response.json().catch(() => ({}));
  if (response.status === 503 && data?.error?.code === 'VERSION_SKEW') return { retry: true };
  if (!response.ok) throw new Error(data?.error?.message ?? `HTTP ${response.status}`);
  return data;
}

function waitForKey(seconds) {
  return new Promise(done => {
    if (!process.stdin.isTTY) return done();
    const timer = setTimeout(done, seconds * 1000);
    process.stdin.setRawMode(true); process.stdin.resume();
    process.stdin.once('data', () => { clearTimeout(timer); done(); });
  });
}

// Outside a Herdr pane (an agent running this from a shell) the config directory is not in the environment.
function configDir(env) {
  if (env.HERDR_PLUGIN_CONFIG_DIR) return Promise.resolve(env.HERDR_PLUGIN_CONFIG_DIR);
  return new Promise(done => execFile(env.HERDR_BIN_PATH ?? 'herdr', ['plugin', 'config-dir', 'pacafe.herdr'], (error, out) => done(error ? '' : out.trim())));
}

// Checked before a code is shown, so the barista never approves a connection this terminal cannot keep.
function checkConfigDir(env) {
  const dir = env.HERDR_PLUGIN_CONFIG_DIR;
  if (!dir) throw new Error(say('Herdr did not give this mod a config directory. Install it with herdr plugin install pa-cafe/herdr-mod.', 'Herdr 沒有給這個 mod 設定目錄。請用 herdr plugin install pa-cafe/herdr-mod 安裝。'));
  mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
}

export async function connect(env = process.env) {
  const baseOrigin = validateOrigin(env.PACAFE_ORIGIN || DEFAULT_ORIGIN);
  const origin = baseOrigin.origin;
  checkConfigDir(env);
  const existing = readConnection(env);
  console.log(bold('PA Cafe × Herdr'));
  if (existing?.cafe) console.log(say(`Currently connected to ${existing.cafe}. Approving a new code replaces it.`, `目前連在「${existing.cafe}」。同意新的代碼會換成新的小屋。`));
  const key = await deviceKey();
  let started;
  while (!started || started.retry) {
    started = await post(origin, '/api/herdr/link', { label: hostname().slice(0, 60), publicKey: key.publicKey });
    if (started.retry) await new Promise(done => setTimeout(done, 5000));
  }
  const verificationUrl = validateVerificationUrl(started.verificationUrl, baseOrigin, started.userCode);
  console.log('');
  console.log(say('Approve this code in your cafe:', '到小屋同意這組代碼：'));
  console.log('');
  console.log(`    ${bold(started.userCode)}`);
  console.log('');
  console.log(say('Opening', '正在打開'), verificationUrl);
  console.log(say('(If the browser does not open, visit the address above.)', '（瀏覽器沒打開的話，自己前往上面的網址。）'));
  openBrowser(verificationUrl, { env });
  const deadline = started.expiresAt;
  while (Date.now() < deadline) {
    await new Promise(done => setTimeout(done, (started.interval ?? 3) * 1000));
    let polled;
    try { polled = await post(origin, '/api/herdr/link/poll', { deviceCode: started.deviceCode }); } catch { continue; }
    if (polled.retry || polled.status === 'pending') continue;
    if (polled.status === 'approved') {
      const handover = await openHandover(key.privateKey, polled.sealed);
      const url = validateConnectionUrl(handover?.url, origin);
      const connection = { url, secret: handover.secret, cafe: handover.cafe, house: handover.house };
      saveConnection(env, connection);
      if (existing?.house && existing.url !== connection.url && !await revokeConnection(existing)) console.log(say(`Could not remove the previous Herdr source from ${existing.cafe ?? 'the old cafe'}. Remove it in that cafe's settings.`, `沒能移除「${existing.cafe ?? '舊小屋'}」裡原本的 Herdr 來源，請到那間小屋的設定移除。`));
      console.log('');
      console.log(bold(say(`Connected to ${handover.cafe}.`, `已連到「${handover.cafe}」。`)));
      console.log(say('When a coding agent your residents use in Herdr finishes or gets stuck, the cafe will know.', '住民在 Herdr 裡用的 coding agent 做完或卡住時，小屋都會知道。'));
      notify('PA Cafe', say(`Connected to ${handover.cafe}`, `已連到「${handover.cafe}」`));
      return true;
    }
    console.log('');
    console.log(polled.status === 'denied' ? say('The barista declined this code.', '咖啡師拒絕了這組代碼。') : say('The code expired. Run Connect again.', '代碼過期了，請重新執行「連接 PA Cafe」。'));
    return false;
  }
  console.log(say('The code expired. Run Connect again.', '代碼過期了，請重新執行「連接 PA Cafe」。'));
  return false;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let ok = false;
  try { process.env.HERDR_PLUGIN_CONFIG_DIR ||= await configDir(process.env); ok = await connect(); } catch (error) { console.log(''); console.log(say('Could not connect:', '連不上：'), error instanceof Error ? error.message : String(error)); }
  console.log('');
  console.log(say('Press any key to close.', '按任意鍵關閉。'));
  await waitForKey(ok ? 8 : 120);
  process.exit(ok ? 0 : 1);
}
