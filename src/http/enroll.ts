import type { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { checkAuthArchive } from '../db.ts';
import { AuthStore, clientAuthMethods, makeVerifier, matchesVerifier } from './auth-store.ts';

export async function hiddenLine(
  prompt: string,
  input: Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (raw: boolean) => unknown } = process.stdin,
  output: Writable & { isTTY?: boolean } = process.stderr,
): Promise<string> {
  if (!input.isTTY || !input.setRawMode || !output.isTTY) throw new Error('Owner enrollment requires a local terminal.');
  const raw = input.isRaw ?? false;
  input.setRawMode(true);
  try {
    output.write(prompt);
    input.resume();
    return await new Promise<string>((resolve, reject) => {
      let text = '';
      const receive = (data: Buffer) => {
        for (const character of data.toString('utf8')) {
          if (character === '\u0003' || character === '\u0004') {
            input.off('data', receive);
            reject(new Error('Enrollment canceled.'));
            return;
          }
          if (character === '\r' || character === '\n') {
            input.off('data', receive);
            resolve(text);
            return;
          }
          if (character === '\u007f' || character === '\b') text = text.slice(0, -1);
          else if (text.length < 1024) text += character;
        }
      };
      input.on('data', receive);
    });
  } finally {
    input.setRawMode(raw);
    input.pause();
    output.write('\n');
  }
}

export async function authCommand([command, ...args]: string[]): Promise<void> {
  checkAuthArchive();
  if (command === 'enroll-owner') {
    parseArgs({ args });
    const secret = await hiddenLine('Owner approval secret (64 lowercase hex digits): ');
    if (secret !== await hiddenLine('Repeat approval secret: ')) throw new Error('The two entries differ.');
    const verifier = await makeVerifier(secret);
    const store = new AuthStore(true);
    try {
      const previous = store.enrolledVerifier();
      if (previous && await matchesVerifier(secret, previous)) throw new Error('Use a newly generated approval secret for recovery.');
      store.enrollOwner(verifier);
    } finally { store.close(); }
    console.log('Owner enrolled. Previous grants and pending approvals were revoked.');
    return;
  }

  const store = new AuthStore();
  try {
    switch (command) {
      case 'add-client':
      case 'set-ceiling': {
        const { positionals: [id, ...extra], values } = parseArgs({
          args, allowPositionals: true, options: {
            ceiling: { type: 'string' },
            ...(command === 'add-client' ? {
              'redirect-uri': { type: 'string' },
              'auth-method': { type: 'string', default: 'client_secret_basic' },
            } as const : {}),
          },
        });
        const { ceiling } = values;
        if (!id || extra.length || (ceiling !== 'read' && ceiling !== 'write')) {
          throw new Error('Supply one client ID and --ceiling read|write.');
        }
        if (command === 'set-ceiling') {
          store.setCeiling(id, ceiling);
        } else {
          const method = clientAuthMethods.find(value => value === values['auth-method']);
          const redirect = values['redirect-uri'];
          if (!method || typeof redirect !== 'string') throw new Error('Supply --redirect-uri and a supported --auth-method.');
          if (!process.stdout.isTTY) throw new Error('Client enrollment displays its secret only on a local terminal.');
          console.log(store.addClient(id, redirect, ceiling, method));
        }
        break;
      }
      case 'grants':
        parseArgs({ args });
        console.log(JSON.stringify(store.grants(), null, 2));
        break;
      case 'revoke': {
        // Opaque grant IDs can begin with a hyphen.
        const [id, ...extra] = args[0] === '--' ? args.slice(1) : args;
        if (!id || extra.length || !store.revoke(id)) throw new Error('Supply the ID of an existing grant.');
        console.log('Grant revoked.');
        break;
      }
      default:
        throw new Error('Use hh auth enroll-owner, add-client, set-ceiling, grants, or revoke.');
    }
  } finally {
    store.close();
  }
}
