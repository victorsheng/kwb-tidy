#!/usr/bin/env node
/**
 * kwb-tidy CLI — inspect Kimi WebBridge status, clean up sessions, or run
 * subcommands with guaranteed tab cleanup on exit or signal.
 *
 * Unofficial tool; not affiliated with Kimi / Moonshot AI.
 */

import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { KwbClient, getStatus, resolveBaseUrl } from '../kwb.js';

const USAGE = `kwb-tidy - Automatic session cleanup for Kimi WebBridge (unofficial)

Usage:
  kwb-tidy status [--url <url>] [--json]
  kwb-tidy cleanup [--url <url>] <session...>
  kwb-tidy exec [--url <url>] <session> [--keep] -- <cmd> [args...]
  kwb-tidy --help

Commands:
  status    Print daemon status and capabilities.tab_lifecycle.
  cleanup   Clean up one or more sessions and report closed tab counts.
  exec      Run <cmd> with KIMI_WEBBRIDGE_SESSION=<session> (inheriting stdio),
            always cleaning up the session on exit, failure, or signal unless --keep.

Environment:
  KWB_URL            Override daemon URL (default: http://127.0.0.1:10086)
  KWB_TIDY_PREFIX    Override tab-group title prefix (default: "🤖 ")
`;

function parseGlobalAndOptions(argv) {
  const positional = [];
  let url;
  let keep = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --url');
      }
      url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else if (arg === '--keep') {
      keep = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  return { positional, url, keep, json, help: false };
}

async function cmdStatus(argv) {
  const parsed = parseGlobalAndOptions(argv);
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const baseUrl = resolveBaseUrl(parsed.url);
  const raw = await getStatus({ url: baseUrl });
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(raw, null, 2)}\n`);
    return 0;
  }

  const payload =
    raw && raw.ok === true && raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const capabilities = payload?.capabilities ?? {};
  const tabLifecycle = capabilities.tab_lifecycle;
  const lifecycleLabel =
    tabLifecycle === 1 || tabLifecycle === true ? `${tabLifecycle} (supported)` : `${tabLifecycle ?? 'absent'} (unsupported)`;

  process.stdout.write(`daemon: ${baseUrl}\n`);
  if (payload?.status !== undefined) {
    process.stdout.write(`status: ${payload.status}\n`);
  }
  if (payload?.version !== undefined) {
    process.stdout.write(`version: ${payload.version}\n`);
  }
  if (payload?.connected !== undefined) {
    process.stdout.write(`extension_connected: ${payload.connected}\n`);
  }
  process.stdout.write(`capabilities.tab_lifecycle: ${lifecycleLabel}\n`);
  return 0;
}

async function cmdCleanup(argv) {
  const parsed = parseGlobalAndOptions(argv);
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.positional.length === 0) {
    process.stderr.write('Error: cleanup requires at least one <session> argument.\n');
    return 2;
  }

  let allOk = true;
  for (const session of parsed.positional) {
    const client = new KwbClient(session, { url: parsed.url });
    const result = await client.cleanup();
    if (result.ok) {
      process.stdout.write(
        `${session}: closed ${result.closed} tab(s) (via ${result.method})\n`,
      );
    } else {
      allOk = false;
      process.stdout.write(`${session}: cleanup failed\n`);
    }
  }
  return allOk ? 0 : 1;
}

async function cmdExec(argv) {
  const sepIndex = argv.indexOf('--');
  if (sepIndex === -1) {
    if (argv.includes('--help') || argv.includes('-h')) {
      process.stdout.write(USAGE);
      return 0;
    }
    process.stderr.write(
      'Error: exec requires "-- <cmd> [args...]". Example: kwb-tidy exec my-task -- node script.js\n',
    );
    return 2;
  }

  const beforeSep = argv.slice(0, sepIndex);
  const afterSep = argv.slice(sepIndex + 1);

  const parsed = parseGlobalAndOptions(beforeSep);
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.positional.length !== 1) {
    process.stderr.write('Error: exec requires exactly one <session> before "--".\n');
    return 2;
  }
  if (afterSep.length === 0) {
    process.stderr.write('Error: exec requires a command after "--".\n');
    return 2;
  }

  const session = parsed.positional[0];
  const [cmd, ...cmdArgs] = afterSep;
  const childEnv = {
    ...process.env,
    KIMI_WEBBRIDGE_SESSION: session,
  };
  if (parsed.url) {
    childEnv.KWB_URL = resolveBaseUrl(parsed.url);
  }

  const client = new KwbClient(session, { url: parsed.url });

  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      stdio: 'inherit',
      env: childEnv,
    });

    let receivedSignal = null;
    let settled = false;

    const forwardSignal = (sig) => {
      receivedSignal = sig;
      if (child.pid && !child.killed) {
        try {
          child.kill(sig);
        } catch {
          // Child may have already exited.
        }
      }
    };

    const onSigInt = () => forwardSignal('SIGINT');
    const onSigTerm = () => forwardSignal('SIGTERM');

    const removeListeners = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    const finalize = async (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      removeListeners();
      if (!parsed.keep) {
        await client.cleanup();
      }
      resolve(exitCode);
    };

    child.on('error', (err) => {
      process.stderr.write(`[kwb-tidy] Failed to start "${cmd}": ${err.message}\n`);
      const code = err.code === 'ENOENT' ? 127 : 1;
      void finalize(code);
    });

    child.on('exit', (code, signal) => {
      if (code !== null) {
        void finalize(code);
        return;
      }
      const sig = signal || receivedSignal;
      const sigNum = sig && osConstants.signals[sig] ? osConstants.signals[sig] : 1;
      void finalize(128 + sigNum);
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const [subcommand, ...rest] = argv;
  let exitCode = 0;
  try {
    if (subcommand === 'status') {
      exitCode = await cmdStatus(rest);
    } else if (subcommand === 'cleanup') {
      exitCode = await cmdCleanup(rest);
    } else if (subcommand === 'exec') {
      exitCode = await cmdExec(rest);
    } else {
      process.stderr.write(`Unknown command: ${subcommand}\n\n${USAGE}`);
      exitCode = 2;
    }
  } catch (err) {
    process.stderr.write(`[kwb-tidy] Error: ${err.message}\n`);
    exitCode = 1;
  }

  process.exit(exitCode);
}

void main();
