// Makes the HTTPS certificates for the home server, using the OpenSSL that
// comes with Git for Windows (or any openssl on PATH).
//
// Safety design:
//  - A root certificate is created once. Its private key is used a single time,
//    to sign an "intermediate" certificate, and is then deleted. The iPhone
//    trusts only this root.
//  - The intermediate may only vouch for home-network names (*.local,
//    localhost) and private IP addresses (name constraints). So even if this
//    PC were compromised, its keys could not be used to fake real websites.
//  - The server certificate is re-made whenever needed (new IP address, or
//    near expiry) without touching the phone.
//
// Usage: node server/make-cert.mjs [--force-server]
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CERT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'certs');
const p = (name) => path.join(CERT_DIR, name);

export function findOpenSSL() {
  const candidates = [
    process.env.OPENSSL,
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe',
    'openssl',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      execFileSync(c, ['version'], { stdio: 'pipe' });
      return c;
    } catch {
      // try the next one
    }
  }
  throw new Error('OpenSSL was not found. Install Git for Windows (it includes OpenSSL), then try again.');
}

function run(openssl, args) {
  execFileSync(openssl, args, { stdio: 'pipe', env: { ...process.env, OPENSSL_CONF: '' } });
}

/** The names the server answers to: this PC's .local name, localhost, and its LAN addresses. */
export function serverNames() {
  const host = os.hostname().toLowerCase();
  const dns = [`${host}.local`, 'localhost'];
  const ips = ['127.0.0.1'];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vpn|virtual|vethernet|loopback|wsl|hyper-v/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) ips.push(a.address);
    }
  }
  return { host, dns, ips: [...new Set(ips)] };
}

function isPrivate(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function ensureCA(openssl) {
  if (existsSync(p('root.crt')) && existsSync(p('intermediate.crt')) && existsSync(p('intermediate.key'))) return false;
  mkdirSync(CERT_DIR, { recursive: true });

  writeFileSync(
    p('ca.cnf'),
    [
      '[req]',
      'distinguished_name = dn',
      'prompt = no',
      '[dn]',
      'CN = RPG Player Home Root',
      'O = RPG Player (this PC only)',
      '[root_ext]',
      'basicConstraints = critical, CA:TRUE, pathlen:1',
      'keyUsage = critical, keyCertSign, cRLSign',
      'subjectKeyIdentifier = hash',
      '[int_ext]',
      'basicConstraints = critical, CA:TRUE, pathlen:0',
      'keyUsage = critical, keyCertSign, cRLSign',
      'subjectKeyIdentifier = hash',
      'authorityKeyIdentifier = keyid:always',
      'nameConstraints = critical, @nc',
      '[nc]',
      'permitted;DNS.1 = local',
      'permitted;DNS.2 = localhost',
      'permitted;IP.1 = 10.0.0.0/255.0.0.0',
      'permitted;IP.2 = 172.16.0.0/255.240.0.0',
      'permitted;IP.3 = 192.168.0.0/255.255.0.0',
      'permitted;IP.4 = 127.0.0.0/255.0.0.0',
      '',
    ].join('\n'),
  );

  // Root: self-signed, 10 years.
  run(openssl, ['req', '-x509', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
    '-config', p('ca.cnf'), '-extensions', 'root_ext', '-keyout', p('root.key'), '-out', p('root.crt')]);

  // Intermediate: limited to home-network names, signed by the root.
  run(openssl, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-config', p('ca.cnf'),
    '-subj', '/CN=RPG Player Home CA/O=RPG Player (this PC only)', '-keyout', p('intermediate.key'), '-out', p('intermediate.csr')]);
  run(openssl, ['x509', '-req', '-in', p('intermediate.csr'), '-CA', p('root.crt'), '-CAkey', p('root.key'),
    '-CAcreateserial', '-sha256', '-days', '3600', '-extfile', p('ca.cnf'), '-extensions', 'int_ext', '-out', p('intermediate.crt')]);

  // The root key is never needed again; deleting it means nobody can make new,
  // unrestricted certificates that the phone would trust.
  rmSync(p('root.key'), { force: true });
  rmSync(p('intermediate.csr'), { force: true });
  rmSync(p('root.srl'), { force: true });

  // A copy for the iPhone, in the binary format iOS installs most reliably.
  run(openssl, ['x509', '-in', p('root.crt'), '-outform', 'der', '-out', p('rpg-player-root.cer')]);
  return true;
}

/** True if the server certificate is missing, near expiry, or lacks one of the names. */
function serverCertStale(openssl, names) {
  if (!existsSync(p('server.crt')) || !existsSync(p('server.key')) || !existsSync(p('server-names.json'))) return true;
  try {
    const saved = JSON.parse(readFileSync(p('server-names.json'), 'utf8'));
    const want = [...names.dns, ...names.ips];
    if (!want.every((n) => saved.includes(n))) return true;
    // Re-make it 30 days before it expires.
    execFileSync(openssl, ['x509', '-in', p('server.crt'), '-noout', '-checkend', String(30 * 86400)], { stdio: 'pipe' });
    return false;
  } catch {
    return true;
  }
}

/**
 * Keeps the private keys to this user. On a Mac or Linux PC shared with other
 * people, anyone who could read them could make certificates the phone trusts.
 * (Windows ignores these modes; there the user's folder permissions apply.)
 */
function lockKeys() {
  try {
    chmodSync(CERT_DIR, 0o700);
    for (const name of ['intermediate.key', 'server.key']) {
      if (existsSync(p(name))) chmodSync(p(name), 0o600);
    }
  } catch {
    // a file system without modes
  }
}

export function ensureCertificates({ forceServer = false } = {}) {
  const openssl = findOpenSSL();
  const madeCA = ensureCA(openssl);
  lockKeys();
  const names = serverNames();
  if (!madeCA && !forceServer && !serverCertStale(openssl, names)) return { names, madeCA, madeServer: false };

  const san = [...names.dns.map((d, i) => `DNS.${i + 1} = ${d}`), ...names.ips.map((ip, i) => `IP.${i + 1} = ${ip}`)];
  writeFileSync(
    p('server.cnf'),
    [
      '[req]',
      'distinguished_name = dn',
      'prompt = no',
      '[dn]',
      `CN = ${names.dns[0]}`,
      '[server_ext]',
      'basicConstraints = critical, CA:FALSE',
      'keyUsage = critical, digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectKeyIdentifier = hash',
      'authorityKeyIdentifier = keyid:always',
      'subjectAltName = @san',
      '[san]',
      ...san,
      '',
    ].join('\n'),
  );
  run(openssl, ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-config', p('server.cnf'),
    '-keyout', p('server.key'), '-out', p('server.csr')]);
  // iPhones accept at most 825 days for certificates from a home-made root.
  run(openssl, ['x509', '-req', '-in', p('server.csr'), '-CA', p('intermediate.crt'), '-CAkey', p('intermediate.key'),
    '-CAcreateserial', '-sha256', '-days', '800', '-extfile', p('server.cnf'), '-extensions', 'server_ext', '-out', p('server-leaf.crt')]);
  // The server sends its own certificate followed by the intermediate.
  writeFileSync(p('server.crt'), readFileSync(p('server-leaf.crt'), 'utf8') + readFileSync(p('intermediate.crt'), 'utf8'));
  writeFileSync(p('server-names.json'), JSON.stringify([...names.dns, ...names.ips]));
  rmSync(p('server.csr'), { force: true });
  lockKeys();
  return { names, madeCA, madeServer: true };
}

// Run directly: make (or refresh) the certificates and say what happened.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = ensureCertificates({ forceServer: process.argv.includes('--force-server') });
  console.log(r.madeCA ? 'Created a new home root certificate (certs/rpg-player-root.cer).' : 'Using the existing home root certificate.');
  console.log(r.madeServer ? `Made a server certificate for: ${[...r.names.dns, ...r.names.ips].join(', ')}` : 'The server certificate is up to date.');
}
