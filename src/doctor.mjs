import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { isNativeId } from './broker.mjs';
import { connectPeer, RemoteError } from './ipc.mjs';
import { currentProvider, currentSession, localCodexSocket, openNativeReceiver } from './native.mjs';

const run = promisify(execFile);

async function installedVersion(binary) {
  try {
    const { stdout } = await run(binary, ['--version'], { timeout: 3_000, maxBuffer: 8_192 });
    return { status: 'available', version: stdout.trim() };
  } catch (error) {
    return error.code === 'ENOENT'
      ? { status: 'missing' }
      : { status: 'unavailable', detail: `Could not read the ${binary} version` };
  }
}

export async function brokerHealth(socketPath, sessionId) {
  let peer;
  try {
    peer = await connectPeer(socketPath);
    const { protocol, version, pid, session } = await peer.request('health', { sessionId });
    const status = protocol === 1 ? 'ready' : 'incompatible';
    return { status, socketPath, version, protocol, pid, session };
  } catch (error) {
    if (error instanceof RemoteError && error.message === 'Unknown bridge operation') {
      return { status: 'legacy', socketPath, detail: 'Restart the broker with the current package to use doctor.' };
    }
    return { status: 'unavailable', socketPath, detail: error.message };
  } finally {
    peer?.close();
  }
}

export async function diagnose({ socketPath, workspace, provider, codexSocket }) {
  let selected;
  let identity;
  let nativeId;
  let issue;
  try {
    selected = currentProvider(provider);
    const envId = selected === 'codex' ? process.env.CODEX_THREAD_ID : process.env.CLAUDE_CODE_SESSION_ID;
    if (selected && isNativeId(envId)) nativeId = envId.toLowerCase();
    identity = currentSession(selected);
    if (identity) nativeId = identity.nativeId;
  } catch (error) {
    issue = error.message;
  }

  const id = nativeId ? `${selected}:${nativeId}` : undefined;
  const [{ session: registration, ...broker }, codex, claude] = await Promise.all([
    brokerHealth(socketPath, id), installedVersion('codex'), installedVersion('claude'),
  ]);
  let session;
  if (registration) {
    session = { status: 'registered', id, transport: registration.transport };
  } else if (identity) {
    try {
      const target = selected === 'codex' ? codexSocket ?? localCodexSocket() : undefined;
      const receiver = await openNativeReceiver(identity, target, () => {});
      receiver.close();
      session = { status: 'ready_to_join', id, transport: selected === 'codex' ? 'codex-queue' : 'claude-inbox' };
    } catch (error) {
      issue = error.message;
    }
  }
  session ??= issue ? { status: 'unavailable', id, detail: issue } : { status: 'outside_session' };
  return {
    ok: broker.status === 'ready' && session.status !== 'unavailable',
    version: manifest.version,
    node: process.version,
    platform: process.platform,
    workspace: registration?.workspace ?? workspace,
    broker,
    session,
    clients: { codex, claude },
  };
}
