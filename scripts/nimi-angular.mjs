import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDevInjectedHeadHtml,
  createDevShellAssetMiddleware,
  DEV_PREVIEW_SANDBOX_PATH,
  injectHeadTagsIntoHtml,
  parseAppManifestV2,
  projectShellBootstrapFromManifest,
} from '@nimiplatform/app-tools/vite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] || 'build';
const require = createRequire(import.meta.url);

function resolveNgBin() {
  const pkgPath = require.resolve('@angular/cli/package.json', { paths: [repoRoot] });
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.ng;
  return path.resolve(path.dirname(pkgPath), binRel);
}

function ensureGeneratedFiles(env) {
  const envGenPath = path.join(repoRoot, 'src', 'app', 'config', 'env.generated.ts');
  if (!existsSync(envGenPath)) {
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'tools', 'load-env.js'), '--ensure'],
      { cwd: repoRoot, env, stdio: 'inherit' },
    );
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  }
  const versionsPath = path.join(repoRoot, 'src', 'environments', 'versions.ts');
  if (!existsSync(versionsPath)) {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'tools', 'git-version.js')],
      {
        cwd: repoRoot,
        env: { ...env, npm_package_version: pkg.version },
        stdio: 'inherit',
      },
    );
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  }
}

function runNgSync(args, env) {
  const ngBin = resolveNgBin();
  const result = spawnSync(process.execPath, [ngBin, ...args], {
    cwd: repoRoot,
    env: {
      ...env,
      NG_CLI_ANALYTICS: 'false',
    },
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function waitForUpstream(port, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const probe = () => {
      const req = http.get(
        { hostname: '127.0.0.1', port, path: '/', timeout: 2000 },
        (res) => {
          res.resume();
          if (res.statusCode && res.statusCode < 500) {
            resolve();
          } else if (Date.now() < deadline) {
            setTimeout(probe, 250);
          } else {
            reject(
              new Error(
                `Angular dev server on 127.0.0.1:${port} returned ${res.statusCode}`,
              ),
            );
          }
        },
      );
      req.on('error', () => {
        if (Date.now() < deadline) {
          setTimeout(probe, 250);
        } else {
          reject(
            new Error(`Timed out waiting for Angular dev server on 127.0.0.1:${port}`),
          );
        }
      });
      req.on('timeout', () => {
        req.destroy();
      });
    };
    probe();
  });
}

async function runDevProxy(isWebCarrier) {
  const env = {
    ...process.env,
    NG_CLI_ANALYTICS: 'false',
    ...(isWebCarrier ? { NIMI_APP_CARRIER: 'web' } : {}),
  };
  ensureGeneratedFiles(env);

  const manifest = parseAppManifestV2(
    readFileSync(path.join(repoRoot, 'nimi.app.yaml'), 'utf8'),
  );

  let localWebServer = null;
  if (env.NIMI_WEB_LOCAL_DEV === '1') {
    const { createNimiLocalWebDevServer } =
      await import('@nimiplatform/app-tools/web/server');
    localWebServer = await createNimiLocalWebDevServer({
      root: repoRoot,
      publicDir: path.join(repoRoot, 'src'),
    });
  }

  const targetPort = localWebServer
    ? localWebServer.port
    : Number(
        env.NIMI_DEV_PORT ||
          (isWebCarrier
            ? manifest.local_development?.web?.local_port
            : new URL(
                manifest.local_development?.electron?.renderer_origin ||
                  'http://127.0.0.1:4421',
              ).port) ||
          4421,
      );

  const upstreamPort = await findFreePort('127.0.0.1');
  const devCarrier = isWebCarrier || localWebServer ? 'hosted-web' : 'managed-web';
  const bootstrap = projectShellBootstrapFromManifest(
    manifest,
    localWebServer
      ? {
          clientId: localWebServer.config.clientId,
          officialWebBaseUrl: localWebServer.config.officialWebBaseUrl,
          realmEnvironmentId: localWebServer.config.realmEnvironmentId,
          realmBaseUrl: localWebServer.config.realmBaseUrl,
          redirectUri: localWebServer.config.redirectUri,
          credentialMode: localWebServer.config.credentialMode,
          localDev: true,
          carrier: 'hosted-web',
          shellVersion: 'dev',
          previewSandboxUrl: DEV_PREVIEW_SANDBOX_PATH,
        }
      : {
          carrier: devCarrier,
          shellVersion: 'dev',
          ...(isWebCarrier ? { previewSandboxUrl: DEV_PREVIEW_SANDBOX_PATH } : {}),
        },
  );
  const headHtml = buildDevInjectedHeadHtml(bootstrap, { includeShellModule: true });
  const devShellMiddleware = localWebServer
    ? localWebServer.middleware
    : createDevShellAssetMiddleware(repoRoot, undefined, {
        crossOriginIsolation: manifest.cross_origin_isolation === true,
      });

  const ngBin = resolveNgBin();
  const child = spawn(
    process.execPath,
    [
      ngBin,
      'serve',
      '--configuration',
      'nimiDev',
      '--host',
      '127.0.0.1',
      '--port',
      String(upstreamPort),
      '--live-reload',
      'true',
    ],
    {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
    },
  );

  let server = null;
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      server?.close();
    } catch {
      // ignore
    }
    try {
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    } catch {
      // ignore
    }
    process.exit(code);
  };

  child.on('exit', (code) => {
    if (!shuttingDown) {
      shutdown(code ?? 1);
    }
  });
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  await waitForUpstream(upstreamPort);

  server = http.createServer((req, res) => {
    devShellMiddleware(req, res, () => {
      const pathname = (req.url || '/').split('?')[0];
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(JSON.stringify({ reasonCode: 'NOT_FOUND', message: 'Not found.' }));
        return;
      }

      const headers = {
        ...req.headers,
        host: `127.0.0.1:${upstreamPort}`,
        'accept-encoding': 'identity',
      };
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: upstreamPort,
          method: req.method,
          path: req.url,
          headers,
        },
        (proxyRes) => {
          const contentType = String(proxyRes.headers['content-type'] || '');
          const isHtml = contentType.toLowerCase().includes('text/html');
          if (!isHtml) {
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.pipe(res);
            return;
          }

          const chunks = [];
          proxyRes.on('data', (chunk) => chunks.push(chunk));
          proxyRes.on('end', () => {
            const rawHtml = Buffer.concat(chunks).toString('utf8');
            const injected = injectHeadTagsIntoHtml(rawHtml, headHtml);
            const outBuf = Buffer.from(injected, 'utf8');
            const outHeaders = { ...proxyRes.headers };
            delete outHeaders['content-length'];
            delete outHeaders['content-encoding'];
            outHeaders['content-length'] = String(outBuf.byteLength);
            res.writeHead(proxyRes.statusCode || 200, outHeaders);
            res.end(outBuf);
          });
        },
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end(`Upstream Angular dev server error: ${err.message}`);
      });
      req.pipe(proxyReq);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const upstreamSocket = net.connect(upstreamPort, '127.0.0.1', () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const val =
          key.toLowerCase() === 'host'
            ? `127.0.0.1:${upstreamPort}`
            : req.rawHeaders[i + 1];
        headerLines.push(`${key}: ${val}`);
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(targetPort, '127.0.0.1', () => resolve());
  });

  console.log(
    `[nimi-angular] Ready (${devCarrier}) on http://127.0.0.1:${targetPort} -> ng serve :${upstreamPort}`,
  );
}

async function runBuild(target) {
  const env = {
    ...process.env,
    NG_CLI_ANALYTICS: 'false',
    ...(target !== 'desktop' ? { NIMI_APP_CARRIER: 'web' } : {}),
    ...(target === 'web-release' ? { NIMI_WEB_RELEASE: '1' } : {}),
  };
  ensureGeneratedFiles(env);

  const outDir =
    target === 'desktop'
      ? path.join(repoRoot, 'dist', 'renderer')
      : path.join(repoRoot, 'dist-web');
  rmSync(outDir, { recursive: true, force: true });

  const configName = target === 'desktop' ? 'nimiDesktop' : 'nimiWeb';
  runNgSync(['build', '--configuration', configName], env);

  if (target === 'web-release') {
    const { hostedWebViteConfig, packHostedWeb } =
      await import('@nimiplatform/app-tools/web/release');
    const manifest = parseAppManifestV2(
      readFileSync(path.join(repoRoot, 'nimi.app.yaml'), 'utf8'),
    );
    const releaseConfig = hostedWebViteConfig(manifest, env, 'same-origin-cookie', {
      root: repoRoot,
      outDir,
    });
    const emitted = [];
    releaseConfig.plugins[0].generateBundle.call({
      emitFile(file) {
        emitted.push(file);
      },
    });
    for (const file of emitted) {
      const dest = path.join(outDir, file.fileName);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, file.source);
    }
    if (env.NIMI_WEB_ARCHIVE) {
      await packHostedWeb(outDir, env.NIMI_WEB_ARCHIVE, { root: repoRoot });
    }
  }
}

if (mode === 'dev-renderer') {
  await runDevProxy(false);
} else if (mode === 'dev-web') {
  await runDevProxy(true);
} else if (mode === 'build') {
  await runBuild('desktop');
} else if (mode === 'build-web') {
  await runBuild('web');
} else if (mode === 'build-web-release') {
  await runBuild('web-release');
} else {
  console.error(`Unknown nimi-angular mode: ${mode}`);
  process.exit(1);
}
