// Installed-image probe only. No referenced timers, IPC or HTTP handles keep the RPC process alive.
import { appendFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
const mark = event => appendFileSync('timeline', `${Date.now()} ${event}\n`);
process.once('SIGTERM', () => mark('SIGTERM'));
process.once('exit', () => mark('exit'));
const poll = setInterval(() => {
  if (!existsSync('start')) return;
  clearInterval(poll);
  mark('start');
  const sessions = [...globalThis.__piAgentServerSessions.values()];
  const model = sessions[0].inner.modelRuntime;
  mark(`shared-${sessions.filter(s => s.inner.modelRuntime === model).length}`);
  const settle = model.settleCredentialWrites.bind(model);
  model.settleCredentialWrites = async () => {
    mark('settle-start');
    await settle();
    mark('settle-end');
  };
  const dispose = model.dispose.bind(model);
  model.dispose = (...args) => { mark('disposed'); return dispose(...args); };
  model.credentials.modify('gate-probe', async () => {
    mark('pending');
    await delay(1500, undefined, { ref: false });
    mark('release');
    if (process.env.PROBE_FAIL === '1') throw new Error('fixture failure');
    return { type: 'api_key', key: randomBytes(32).toString('hex') };
  }).then(() => mark('written'), () => mark('failed'));
}, 25).unref();
