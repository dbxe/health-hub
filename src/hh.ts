#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { backup, doctor, init, migrate, numberField, openServiceDatabase, restore, verify } from './db.ts';
import { pathlessImportError } from './refusal.ts';
import type { BackupKind } from './storage.ts';
import { canonicalZone } from './time.ts';
import { readVocabulary } from './vocabulary.ts';

const usage = `Usage:
  hh init --time-zone <IANA zone> [--day-start-hour <0-23>] [--vocabulary <file>]
  hh migrate
  hh backup [--kind daily|pre-migrate|pre-import]
  hh nightly-backup
  hh restore <file>
  hh verify <file>
  hh import <adapter> [--dry-run]
  hh vocabulary add <file>
  hh doctor [--fix]
  hh auth enroll-owner
  hh auth add-client <id> --redirect-uri <https URL> --ceiling read|write [--auth-method client_secret_basic|client_secret_post]
  hh auth set-ceiling <id> --ceiling read|write
  hh auth grants
  hh auth revoke <grant-id>

Stop the service and any imports before migrating or restoring.
Installation home is set by HEALTH_HUB_HOME (default: ~/.health-hub).`;

function readTimeZone(timeZone: string | undefined): string {
  if (!timeZone) throw new Error('init requires --time-zone');
  const canonical = canonicalZone(timeZone);
  if (canonical === undefined) throw new Error(`Invalid IANA time zone: ${timeZone}`);
  return canonical;
}

function readBackupKind(kind: string): BackupKind {
  if (kind === 'daily' || kind === 'pre-migrate' || kind === 'pre-import') return kind;
  throw new Error(`Unknown backup kind: ${kind}`);
}

function reportPending(pending: ReadonlyArray<{ name: string }>): void {
  if (pending.length > 0) console.log(`Pending migrations: ${pending.map(file => file.name).join(', ')}. Run hh migrate.`);
}

async function run([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case '--help':
    case '-h':
    case undefined:
      console.log(usage);
      break;
    case 'init': {
      const { values } = parseArgs({
        args,
        options: {
          'time-zone': { type: 'string' },
          'day-start-hour': { type: 'string', default: '4' },
          vocabulary: { type: 'string' },
        },
      });
      const hour = values['day-start-hour'];
      if (!/^(?:[01]?[0-9]|2[0-3])$/.test(hour)) throw new Error('--day-start-hour must be an integer from 0 to 23');
      const file = init(readTimeZone(values['time-zone']), Number(hour), values.vocabulary);
      console.log(`Initialized ${file}`);
      break;
    }
    case 'migrate': {
      parseArgs({ args });
      const count = migrate();
      console.log(count === 0 ? 'Database is up to date' : `Applied ${count} migration(s)`);
      break;
    }
    case 'backup': {
      const { values } = parseArgs({ args, options: { kind: { type: 'string', default: 'daily' } } });
      console.log(backup(readBackupKind(values.kind)));
      break;
    }
    case 'nightly-backup': {
      parseArgs({ args });
      const { nightlyBackup } = await import('./nightly-backup.ts');
      await nightlyBackup(process.env.HEALTH_HUB_BACKUP_CONFIG);
      break;
    }
    case 'restore':
    case 'verify': {
      const { positionals: [file, ...extra] } = parseArgs({ args, allowPositionals: true });
      if (!file || extra.length > 0) throw new Error(`${command} requires one backup file`);
      const pending = command === 'restore' ? restore(file) : verify(file);
      console.log(`${command === 'restore' ? 'Restored' : 'Verified'} ${file}`);
      reportPending(pending);
      break;
    }
    case 'doctor': {
      const { values } = parseArgs({ args, options: { fix: { type: 'boolean' } } });
      let hasFindings = false;
      doctor(values.fix ?? false, finding => {
        hasFindings = true;
        console.log(`Finding: ${finding}`);
      }, line => console.log(line));
      if (!hasFindings) console.log('Database checks passed');
      break;
    }
    case 'auth': {
      const { authCommand } = await import('./http/enroll.ts');
      await authCommand(args);
      break;
    }
    case 'vocabulary': {
      const { positionals: [action, file, ...extra] } = parseArgs({ args, allowPositionals: true });
      if (action !== 'add' || !file || extra.length > 0) throw new Error('Usage: hh vocabulary add <file>');
      const vocabulary = readVocabulary(file);
      const { Writer } = await import('./core.ts');
      const db = openServiceDatabase();
      try {
        const report = db.atomic(() => {
          const source = db.find('source', { key: 'cli' });
          if (!source) throw new Error('Installation has no CLI source');
          return new Writer(db, { id: numberField(source, 'id') }, new Date()).addVocabulary(vocabulary);
        });
        console.log(JSON.stringify(report, null, 2));
      } finally {
        db.close();
      }
      break;
    }
    case 'import': {
      const { positionals: [file, ...extra], values } = parseArgs({
        args, allowPositionals: true, options: { 'dry-run': { type: 'boolean' } },
      });
      if (!file || extra.length > 0) throw new Error('import requires one adapter module');
      const { importAdapter } = await import('./import-adapter.ts');
      const report = await importAdapter(file, values['dry-run'] ?? false);
      if ('outcome' in report) {
        console.log(JSON.stringify(report));
        if (report.outcome === 'failed') process.exitCode = 1;
      } else {
        console.log(JSON.stringify(report, null, 2));
      }
      break;
    }
    default:
      throw new Error(`Unknown command: ${command}. Run hh --help.`);
  }
}

process.umask(0o077);
try {
  await run(process.argv.slice(2));
} catch (error) {
  const message = process.argv[2] === 'import'
    ? pathlessImportError(error, 'Cannot read the adapter or archive. Check the input and run hh doctor.')
    : error instanceof Error ? error.message : String(error);
  console.error(`hh: ${message}`);
  process.exitCode = 1;
}
