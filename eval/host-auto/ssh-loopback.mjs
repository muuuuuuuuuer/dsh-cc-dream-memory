// Optional offline acceptance test. No access to SSH config, keys or external hosts.
// A one-use loopback SSH server accepts only a generated credential and one
// fixed operation, starting the installed DSH daemon in the synthetic project.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export async function loopback(ctx, runtime, agent, root) {
  const execHosts = ctx.get('execHosts');
  assert.ok(execHosts, 'DSH execHosts not mounted');
  const ssh = createRequire(path.resolve(process.env.CC_SSH_TEST_DIR, 'package.json'))('ssh2');
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });
  const hostPublic = ssh.utils.parseKey(key).getPublicSSH();
  const password = randomBytes(32).toString('hex');
  const directory = path.join(root, 'remote-test');
  await fs.mkdir(directory);
  const daemon = path.join(root, 'daemon.mjs');
  await fs.copyFile(path.join(process.resourcesPath ?? path.join(path.dirname(process.execPath), 'resources'),
    'app.asar/dsh/node_modules/@deepseek-ai/dsh-exec-host/lib/daemon.js'), daemon);
  const node = process.execPath;
  const clients = new Set();
  let failure = '';
  const server = new ssh.Server({ hostKeys: [key] }, connection => {
    clients.add(connection);
    connection.on('error', () => {}).on('close', () => clients.delete(connection));
    connection.on('authentication', auth => {
      if (auth.method === 'password' && auth.username === 'fixture' && auth.password === password) auth.accept();
      else auth.reject();
    });
    connection.on('ready', () => connection.on('session', accept => {
      accept().on('exec', (allow, reject, info) => {
        if (info.command !== 'dsh-stdio') return reject();
        const stream = allow();
        const child = spawn(node, ['--expose-internals', daemon, 'serve', '--stdio'], { cwd: directory, windowsHide: true,
          env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot, TEMP: root, USERPROFILE: root, PATH: path.dirname(node) } });
        child.stderr.on('data', buf => { failure += buf.toString().slice(0, 500); });
        child.on('error', error => { failure = error.message; });
        stream.pipe(child.stdin);
        child.stdout.pipe(stream);
        stream.on('close', () => child.kill());
        child.on('close', () => stream.end());
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const id = 'cc-memory-ssh-test';
  const remove = execHosts.register({ handle: execHosts.handle(id), displayName: 'SSH fixture' }, {
    async open({ signal }) {
      const client = new ssh.Client();
      signal.addEventListener('abort', () => client.end(), { once: true });
      const stream = await new Promise((resolve, reject) => {
        client.on('error', reject).on('ready', () => client.exec('dsh-stdio', (err, stream) => err ? reject(err) : resolve(stream)));
        client.connect({ host: '127.0.0.1', port: server.address().port, username: 'fixture', password,
          hostVerifier: bytes => bytes.equals(hostPublic) });
      });
      const ended = new Promise(resolve => stream.on('close', () => resolve(Error(failure || 'closed'))));
      return { input: stream, output: stream, security: { kind: 'authenticated-transport' }, ended, close: () => client.end() };
    },
  });
  try {
    await execHosts.capabilities(execHosts.handle(id), { signal: AbortSignal.timeout(7000) });
    const cwd = ctx.get('workingDirectory').get(agent.session);
    const local = await runtime.forAgent(agent);
    await fs.writeFile(path.join(cwd, 'anchor.js'), 'const marker = 999;');
    await fs.writeFile(path.join(directory, 'anchor.js'), 'const marker = 1;');
    agent.session.append('workspace-root/change', { cwd, host: { id, cwd: directory } });
    const project = await runtime.forAgent(agent);
    assert.notEqual(project.store, local.store);
    const call = (name, args) => runtime.memoryTools.get(name).execute(args, { sessionId: agent.id, agent });
    const saved = await call('memory_save', { type: 'project', name: 'anchor', content: 'Check the marker value.', sources: ['anchor.js#marker'] });
    assert.ok(saved.ok, JSON.stringify(saved));
    const inspect = () => call('memory_read', { file: saved.file });
    const before = await inspect();
    assert.equal(before.sourcesCheck?.[0]?.basis, 'matches-recorded-version', JSON.stringify(before.sourcesCheck));
    await fs.writeFile(path.join(directory, 'anchor.js'), 'const marker = 2;');
    const after = await inspect();
    assert.equal(after.sourcesCheck[0].status, 'changed');
    agent.session.append('workspace-root/change', { cwd });
    assert.equal((await runtime.forAgent(agent)).store, local.store);
    return { transport: 'SSH loopback', version: before.sourcesCheck[0].basis, edited: after.sourcesCheck[0].status, backToLocal: true };
  } finally {
    remove();
    for (const client of clients) client.end();
    server.close();
  }
}
