import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const IMAGE = 'carbone-reports-web-nginx:it';
const INDEX = '<!doctype html><title>stub</title>';

let network: StartedNetwork;
let upstream: StartedTestContainer;
const started: StartedTestContainer[] = [];
let certs: string;

/** Заглушка API и OnlyOffice: nginx отвечает своим именем на любой путь. */
const STUB_CONF = `client_max_body_size 100m;
server {
  listen 3000; location ~ /proto$ { return 200 "$http_x_forwarded_proto"; }
  location / { return 200 "api-stub $request_uri"; }
}
server {
  listen 80; location ~ /proto$ { return 200 "$http_x_forwarded_proto"; }
  location / { return 200 "oo-stub $request_uri"; }
}`;

beforeAll(async () => {
  await GenericContainer.fromDockerfile(ROOT, 'docker/web.Dockerfile')
    .withBuildkit()
    .withTarget('nginx')
    .build(IMAGE, { deleteOnExit: false });
  network = await new Network().start();
  // Имена как в k8s: полное имя сервиса с точками (резолвер nginx не применяет домены поиска).
  upstream = await new GenericContainer('nginx:1.30-alpine')
    .withCopyContentToContainer([{ content: STUB_CONF, target: '/etc/nginx/conf.d/default.conf' }])
    .withNetwork(network)
    .withNetworkAliases(
      'cr-api.ns.svc.cluster.local',
      'cr-onlyoffice.ns.svc.cluster.local',
      'api',
      'onlyoffice',
    )
    .start();
  certs = mkdtempSync(join(tmpdir(), 'web-certs-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-keyout',
      join(certs, 'privkey.pem'),
      '-out',
      join(certs, 'fullchain.pem'),
    ],
    { stdio: 'ignore' },
  );
}, 600_000);

afterAll(async () => {
  await Promise.all(started.map((c) => c.stop()));
  await upstream?.stop();
  await network?.stop();
  if (certs) rmSync(certs, { recursive: true, force: true });
});

async function web(env: Record<string, string>, opts: { tls?: boolean; cades?: string } = {}) {
  const content = [{ content: INDEX, target: '/usr/share/nginx/html/index.html' }];
  // Скрипт КриптоПро администратор монтирует в /usr/share/nginx/cades (том compose, ConfigMap Helm).
  if (opts.cades !== undefined)
    content.push({ content: opts.cades, target: '/usr/share/nginx/cades/cadesplugin_api.js' });
  let c = new GenericContainer(IMAGE)
    .withEnvironment(env)
    .withNetwork(network)
    .withCopyContentToContainer(content)
    .withExposedPorts(...(opts.tls ? [80, 443] : [80]))
    .withWaitStrategy(Wait.forListeningPorts());
  if (opts.tls)
    c = c.withCopyFilesToContainer([
      { source: join(certs, 'fullchain.pem'), target: '/etc/nginx/certs/fullchain.pem' },
      { source: join(certs, 'privkey.pem'), target: '/etc/nginx/certs/privkey.pem' },
    ]);
  const s = await c.start();
  started.push(s);
  return s;
}
const url = (c: StartedTestContainer, port: number, path: string) =>
  `http://${c.getHost()}:${c.getMappedPort(port)}${path}`;

describe('образ web: nginx', () => {
  it('http (k8s): /api и /onlyoffice по полным именам сервисов, резолвер из resolv.conf, HSTS, CSP', async () => {
    const c = await web({
      NGINX_MODE: 'http',
      API_UPSTREAM: 'http://cr-api.ns.svc.cluster.local:3000',
      ONLYOFFICE_UPSTREAM: 'http://cr-onlyoffice.ns.svc.cluster.local',
    });
    const api = await fetch(url(c, 80, '/api/health'));
    expect(await api.text()).toBe('api-stub /api/health');
    expect(api.headers.get('strict-transport-security')).toBe('max-age=31536000');
    const oo = await fetch(url(c, 80, '/onlyoffice/healthcheck'));
    expect(await oo.text()).toBe('oo-stub /healthcheck');
    const page = await fetch(url(c, 80, '/'), { redirect: 'manual' });
    expect(page.status).toBe(200);
    const csp = page.headers.get('content-security-policy');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src-attr 'unsafe-inline'");
    const scriptSrc = csp
      ?.split(';')
      .map((directive) => directive.trim())
      .find((directive) => directive.startsWith('script-src '));
    expect(scriptSrc).toBe("script-src 'self'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(page.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect((await fetch(url(c, 80, '/internal/x'))).status).toBe(404);
    // За Ingress схему клиента отдаёт X-Forwarded-Proto; без заголовка — $scheme.
    for (const path of ['/api/proto', '/onlyoffice/proto']) {
      const withHeader = await fetch(url(c, 80, path), {
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      expect(await withHeader.text()).toBe('https');
      expect(await (await fetch(url(c, 80, path))).text()).toBe('http');
    }
    const conf = await c.exec(['cat', '/etc/nginx/snippets/common.conf']);
    const ns = (
      await c.exec(['awk', '$1 == "nameserver" { print $2; exit }', '/etc/resolv.conf'])
    ).output.trim();
    expect(conf.output).toContain(`resolver ${ns} valid=10s ipv6=off;`);
    // Переменные nginx не тронуты envsubst.
    expect(conf.output).toContain('proxy_set_header Host $http_host;');

    // Архив шаблонов — до 51 МБ только на маршрутах загрузки; прочие /api — 25 МБ (§33.2).
    const post = (path: string, mb: number) =>
      fetch(url(c, 80, path), { method: 'POST', body: new Uint8Array(mb * 1024 * 1024) });
    for (const path of ['/api/templates/import', '/api/templates/import/preview']) {
      const r = await post(path, 30);
      expect(await r.text()).toBe(`api-stub ${path}`);
    }
    const other = await post('/api/templates/upload', 30);
    expect(other.status).toBe(413);
    expect((await other.json()).error.code).toBe('PAYLOAD_TOO_LARGE');
    expect((await post('/api/templates/import', 52)).status).toBe(413);
  });

  it('tls (compose, по умолчанию): 80 → 301 на https, 443 с сертификатами, адреса api/onlyoffice по умолчанию', async () => {
    const c = await web({}, { tls: true });
    const plain = await fetch(url(c, 80, '/x'), { redirect: 'manual' });
    expect(plain.status).toBe(301);
    const body = await new Promise<string>((resolve, reject) => {
      https
        .get(
          {
            host: c.getHost(),
            port: c.getMappedPort(443),
            path: '/api/me',
            rejectUnauthorized: false,
          },
          (res) => {
            let s = '';
            res.on('data', (d) => (s += d));
            res.on('end', () => resolve(s));
          },
        )
        .on('error', reject);
    });
    expect(body).toBe('api-stub /api/me');
    const proto = await new Promise<string>((resolve, reject) => {
      https
        .get(
          {
            host: c.getHost(),
            port: c.getMappedPort(443),
            path: '/api/proto',
            rejectUnauthorized: false,
          },
          (res) => {
            let s = '';
            res.on('data', (d) => (s += d));
            res.on('end', () => resolve(s));
          },
        )
        .on('error', reject);
    });
    expect(proto).toBe('https');
  });

  it('dev: только HTTP, без HSTS', async () => {
    const c = await web({ NGINX_MODE: 'dev' });
    const page = await fetch(url(c, 80, '/'));
    expect(page.status).toBe(200);
    expect(page.headers.get('strict-transport-security')).toBeNull();
  });

  it('cadesplugin_api.js: без файла — 404 (не index.html), с файлом из тома — 200, JavaScript, заголовки безопасности', async () => {
    const absent = await web({ NGINX_MODE: 'dev' });
    const miss = await fetch(url(absent, 80, '/cadesplugin_api.js'));
    expect(miss.status).toBe(404);
    expect(await miss.text()).not.toContain('<title>stub</title>');

    const SCRIPT = '/* cadesplugin stub */ var cadesplugin = {};';
    const c = await web({ NGINX_MODE: 'http', API_UPSTREAM: 'http://api:3000' }, { cades: SCRIPT });
    const r = await fetch(url(c, 80, '/cadesplugin_api.js'));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/javascript/);
    expect(await r.text()).toBe(SCRIPT);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
  });

  it('неверный NGINX_MODE — контейнер не стартует, в логе понятная ошибка', async () => {
    const c = new GenericContainer(IMAGE)
      .withEnvironment({ NGINX_MODE: 'bogus' })
      .withNetwork(network);
    // Контейнер завершается сразу: ждём его остановки, а не открытых портов.
    const s = await c
      .withWaitStrategy(Wait.forLogMessage('NGINX_MODE: ожидается tls, http или dev'))
      .start();
    started.push(s);
    const inspect = () =>
      execFileSync(
        'docker',
        ['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', s.getId()],
        {
          encoding: 'utf8',
        },
      ).trim();
    for (let i = 0; i < 50 && !inspect().startsWith('exited'); i++)
      await new Promise((r) => setTimeout(r, 200));
    expect(inspect()).toBe('exited 1');
    const logs = await s.logs();
    let out = '';
    for await (const l of logs) out += String(l);
    expect(out).toContain('NGINX_MODE: ожидается tls, http или dev');
  });

  it('шаблон и режимы в репозитории — те же файлы, что копирует Dockerfile', () => {
    const df = readFileSync(join(ROOT, 'docker/web.Dockerfile'), 'utf8');
    for (const f of [
      'templates/',
      'server-tls.conf',
      'server-http.conf',
      'server-dev.conf',
      '15-carbone-reports.envsh',
    ])
      expect(df).toContain(`docker/nginx/${f}`);
  });
});
