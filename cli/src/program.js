import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import {
  DEFAULT_TIMEOUT_MS,
  apiRequest,
  buildWsUrl,
  formatDate,
  formatError,
  resolveConfig,
  truncate,
} from './client.js';
import { createWatchSession } from './watch.js';

/**
 * Resolve the transfers endpoint path from direction flag.
 */
export function resolveTransfersEndpoint(address, direction = 'all') {
  const normalized = String(direction).toLowerCase();
  if (normalized === 'all') {
    return { endpoint: `/transfers/address/${address}`, direction: 'all' };
  }
  if (normalized === 'incoming') {
    return { endpoint: `/transfers/incoming/${address}`, direction: 'incoming' };
  }
  if (normalized === 'outgoing') {
    return { endpoint: `/transfers/outgoing/${address}`, direction: 'outgoing' };
  }
  throw new Error(`Invalid direction "${direction}". Use 'incoming', 'outgoing', or 'all'.`);
}

/**
 * Create a configured Commander program instance with injectable I/O and
 * network dependencies so every command can be unit-tested without spawning
 * a subprocess.
 */
export function createProgram({
  env = process.env,
  fetchImpl = globalThis.fetch,
  WebSocketImpl,
  watchOptions = {},
  stdout = (msg) => console.log(msg),
  stderr = (msg) => console.error(msg),
  exit = (code) => process.exit(code),
  registerSignal = (signal, handler) => process.once(signal, handler),
} = {}) {
  const program = new Command();

  program
    .name('wraith')
    .description('👻 CLI for Wraith — Stellar Soroban incoming token transfer indexer')
    .version('1.0.0')
    .option('--url <url>', 'Wraith API base URL (or set WRAITH_URL)')
    .option('--network <network>', 'Stellar network: testnet or mainnet (or set WRAITH_NETWORK)')
    .option('--timeout <ms>', `Request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})`);

  function handleError(err) {
    stderr(chalk.red(`Error: ${formatError(err)}`));
    exit(1);
  }

  function getConfig(cmd) {
    const globals = cmd.optsWithGlobals();
    return resolveConfig(
      {
        url: globals.url,
        network: globals.network,
        timeout: globals.timeout,
      },
      env
    );
  }

  // ── Command: transfers ──────────────────────────────────────────────────────

  program
    .command('transfers')
    .description('Query token transfers for a given Stellar address')
    .requiredOption('-a, --account <address>', 'Stellar G... address to query')
    .option('-c, --contract <id>', 'Filter by token contract ID (C...)')
    .option('-d, --direction <type>', 'Transfer direction: incoming, outgoing, or all', 'all')
    .option('--from-ledger <num>', 'Filter from a specific ledger sequence')
    .option('--to-ledger <num>', 'Filter to a specific ledger sequence')
    .option('--from-date <date>', 'Filter from a specific ISO 8601 date')
    .option('--to-date <date>', 'Filter to a specific ISO 8601 date')
    .option('--event-type <types>', 'Comma-separated event types (transfer,mint,burn,clawback)')
    .option('--limit <limit>', 'Page size limit (default: 50, max: 200)')
    .option('--offset <offset>', 'Pagination offset (default: 0)')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (options, cmd) => {
      try {
        const config = getConfig(cmd);
        const address = options.account;
        const { endpoint, direction } = resolveTransfersEndpoint(address, options.direction);

        const params = {
          contractId: options.contract,
          fromLedger: options.fromLedger,
          toLedger: options.toLedger,
          fromDate: options.fromDate,
          toDate: options.toDate,
          eventType: options.eventType,
          limit: options.limit,
          offset: options.offset,
        };

        const result = await apiRequest(config, endpoint, params, {}, fetchImpl);

        if (options.json) {
          stdout(JSON.stringify(result, null, 2));
          return;
        }

        if (!result.transfers || result.transfers.length === 0) {
          stdout(chalk.yellow('No transfers found matching the criteria.'));
          return;
        }

        stdout(chalk.bold(`\n👻 Transfers for ${chalk.cyan(address)}`));
        const countLine = result.total !== undefined
          ? `Showing ${result.transfers.length} of ${result.total} total transfers\n`
          : `Showing ${result.transfers.length} transfers\n`;
        stdout(chalk.gray(countLine));

        const table = new Table({
          head: [
            chalk.blue('Date (UTC)'),
            chalk.blue('Type'),
            direction === 'all' ? chalk.blue('Dir') : null,
            chalk.blue('From Address'),
            chalk.blue('To Address'),
            chalk.blue('Amount'),
            chalk.blue('Token / Contract'),
            chalk.blue('Ledger'),
            chalk.blue('Tx Hash'),
          ].filter(Boolean),
          colWidths: [21, 10, direction === 'all' ? 10 : null, 18, 18, 16, 18, 10, 14].filter(Boolean),
          wordWrap: true,
        });

        result.transfers.forEach((t) => {
          const typeColor = t.eventType === 'mint' ? chalk.green
            : t.eventType === 'burn' ? chalk.red
              : t.eventType === 'clawback' ? chalk.red
                : chalk.white;

          const dirColor = t.direction === 'incoming' ? chalk.green : chalk.red;

          const row = [
            formatDate(t.ledgerClosedAt),
            typeColor(t.eventType),
            direction === 'all' ? dirColor(t.direction || '') : null,
            truncate(t.fromAddress),
            truncate(t.toAddress),
            chalk.bold(t.displayAmount),
            chalk.cyan(truncate(t.contractId)),
            t.ledger.toString(),
            truncate(t.txHash, 6, 4),
          ].filter(Boolean);

          table.push(row);
        });

        stdout(table.toString());
      } catch (err) {
        handleError(err);
      }
    });

  // ── Command: summary ────────────────────────────────────────────────────────

  program
    .command('summary <address>')
    .description('Get token balance and transaction activity summaries')
    .option('-c, --contract <id>', 'Filter summary by token contract ID (C...)')
    .option('--from-date <date>', 'Filter from a specific ISO 8601 date')
    .option('--to-date <date>', 'Filter to a specific ISO 8601 date')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (address, options, cmd) => {
      try {
        const config = getConfig(cmd);
        const params = {
          contractId: options.contract,
          fromDate: options.fromDate,
          toDate: options.toDate,
        };

        const result = await apiRequest(config, `/summary/${address}`, params, {}, fetchImpl);

        if (options.json) {
          stdout(JSON.stringify(result, null, 2));
          return;
        }

        if (!result.tokens || result.tokens.length === 0) {
          stdout(chalk.yellow('No token summary records found for this account.'));
          return;
        }

        stdout(chalk.bold(`\n📊 Token Summary for ${chalk.cyan(address)}`));
        if (result.window?.fromDate || result.window?.toDate) {
          const start = result.window.fromDate ? formatDate(result.window.fromDate) : 'Beginning';
          const end = result.window.toDate ? formatDate(result.window.toDate) : 'Present';
          stdout(chalk.gray(`Timeframe: ${start} to ${end}`));
        }
        stdout('');

        const table = new Table({
          head: [
            chalk.blue('Token / Contract'),
            chalk.blue('Total Received'),
            chalk.blue('Total Sent'),
            chalk.blue('Net Flow'),
            chalk.blue('Tx Count'),
          ],
          colWidths: [22, 18, 18, 18, 10],
        });

        result.tokens.forEach((t) => {
          const netFlowBig = BigInt(t.netFlow);
          const netFlowColor = netFlowBig > 0n ? chalk.green : netFlowBig < 0n ? chalk.red : chalk.white;

          table.push([
            chalk.cyan(truncate(t.contractId)),
            t.displayTotalReceived,
            t.displayTotalSent,
            netFlowColor(t.displayNetFlow),
            t.txCount.toString(),
          ]);
        });

        stdout(table.toString());
      } catch (err) {
        handleError(err);
      }
    });

  // ── Command: watch ──────────────────────────────────────────────────────────

  program
    .command('watch <address>')
    .description('Stream live incoming/outgoing transfers for an address via WebSockets')
    .option('-c, --contract <id>', 'Filter events by token contract ID (C...)')
    .option('--json', 'Output live events as raw JSON lines')
    .action((address, options, cmd) => {
      let config;
      try {
        config = getConfig(cmd);
      } catch (err) {
        handleError(err);
        return;
      }

      const wsUrl = buildWsUrl(config.baseUrl, address, config.network);
      if (!options.json) {
        stdout(chalk.bold(`\n👀 Watching transfers for ${chalk.cyan(address)}`));
        stdout(chalk.gray(`Connecting to stream at: ${wsUrl}`));
        if (options.contract) {
          stdout(chalk.gray(`Filter: showing only contract ${chalk.cyan(options.contract)}`));
        }
        stdout(chalk.gray('Press Ctrl+C to stop.\n'));
      }

      const session = createWatchSession({
        baseUrl: config.baseUrl,
        address,
        network: config.network,
        contract: options.contract,
        ...(WebSocketImpl ? { WebSocketImpl } : {}),
        ...watchOptions,
        onOpen: () => {
          if (!options.json) {
            stdout(chalk.green('⚡ Connection established! Listening for new events...\n'));
          }
        },
        onTransfer: (transfer) => {
          if (options.json) {
            stdout(JSON.stringify(transfer));
            return;
          }

          const dateStr = formatDate(transfer.ledgerClosedAt).split(' ')[1] || transfer.ledgerClosedAt;
          const amt = chalk.bold(transfer.displayAmount);
          const token = chalk.cyan(truncate(transfer.contractId, 6, 6));

          let action = '';
          if (transfer.eventType === 'mint') {
            action = `${chalk.green('MINT')} ${amt} ${token} to ${chalk.yellow(truncate(transfer.toAddress))}`;
          } else if (transfer.eventType === 'burn') {
            action = `${chalk.red('BURN')} ${amt} ${token} from ${chalk.yellow(transfer.fromAddress ? truncate(transfer.fromAddress) : 'null')}`;
          } else if (transfer.eventType === 'clawback') {
            action = `${chalk.red('CLAWBACK')} ${amt} ${token} from ${chalk.yellow(transfer.fromAddress ? truncate(transfer.fromAddress) : 'null')}`;
          } else if (transfer.fromAddress === address) {
            action = `${chalk.red('SENT')} ${amt} ${token} -> ${chalk.yellow(truncate(transfer.toAddress))}`;
          } else {
            action = `${chalk.green('RECV')} ${amt} ${token} <- ${chalk.yellow(truncate(transfer.fromAddress))}`;
          }

          stdout(`[${chalk.gray(dateStr)}] Ledger ${chalk.blue(transfer.ledger)} | ${action}`);
        },
        onError: (err) => {
          stderr(chalk.red(`WebSocket Error: ${err.message}`));
        },
        onClose: ({ code, reason, willReconnect }) => {
          if (!options.json) {
            const detail = reason || 'No reason specified';
            stdout(chalk.yellow(`\n🔌 Connection closed (code ${code}): ${detail}`));
            if (!willReconnect) {
              stdout(chalk.gray('Stopped watching.'));
            }
          }
        },
        onReconnectScheduled: ({ delayMs, attempt }) => {
          if (!options.json) {
            const seconds = (delayMs / 1000).toFixed(delayMs % 1000 === 0 ? 0 : 1);
            stdout(chalk.gray(`Reconnecting in ${seconds}s (attempt ${attempt})...`));
          }
        },
      });

      const handleShutdown = () => {
        session.stop();
        if (!options.json) {
          stdout(chalk.gray('\nStopped watching. Goodbye!'));
        }
        exit(0);
      };

      registerSignal('SIGINT', handleShutdown);
      registerSignal('SIGTERM', handleShutdown);
    });

  // ── Command: webhooks ───────────────────────────────────────────────────────

  const SECRET_ENV = 'WRAITH_WEBHOOK_SECRET';

  /** The secret of the subscription: the flag first, then the environment. */
  function webhookSecret(options) {
    const secret = String(options.secret ?? env[SECRET_ENV] ?? '').trim();
    return secret === '' ? undefined : secret;
  }

  /**
   * The header that proves a subscription is the caller's. A header holds one
   * byte per character and the API reads UTF-8, so the bytes are spelled out.
   */
  function secretHeaders(options) {
    const secret = webhookSecret(options);
    if (!secret) return {};
    return { Authorization: Buffer.from(`Bearer ${secret}`, 'utf8').toString('latin1') };
  }

  const webhooks = program
    .command('webhooks')
    .description('Manage webhook subscriptions (subcommand)');

  webhooks
    .command('list')
    .description('List the webhooks created with your secret')
    .option('-s, --secret <secret>', `Secret the webhooks were created with (or set ${SECRET_ENV})`)
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (options, cmd) => {
      try {
        const config = getConfig(cmd);
        const result = await apiRequest(
          config,
          '/webhooks',
          {},
          { headers: secretHeaders(options) },
          fetchImpl
        );

        if (options.json) {
          stdout(JSON.stringify(result, null, 2));
          return;
        }

        const subscriptions = result?.subscriptions ?? [];
        if (subscriptions.length === 0) {
          stdout(chalk.yellow('No webhooks registered.'));
          return;
        }

        stdout(chalk.bold('\n🪝  Active Webhooks\n'));
        const table = new Table({
          head: [chalk.blue('ID'), chalk.blue('URL'), chalk.blue('Events'), chalk.blue('Created At')],
          colWidths: [8, 40, 30, 22],
        });

        subscriptions.forEach((w) => {
          table.push([
            w.id.toString(),
            w.url,
            w.events ? w.events.join(', ') : 'all',
            formatDate(w.createdAt),
          ]);
        });

        stdout(table.toString());
      } catch (err) {
        handleError(err);
      }
    });

  webhooks
    .command('create <url>')
    .description('Register a new webhook subscription')
    .option('-e, --events <list>', 'Comma-separated event types to subscribe to (e.g. transfer,mint)')
    .option('-s, --secret <secret>', `Secret that signs the deliveries (or set ${SECRET_ENV})`)
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (url, options, cmd) => {
      try {
        const config = getConfig(cmd);
        const params = {
          url,
          secret: webhookSecret(options),
          events: options.events ? options.events.split(',').map((e) => e.trim()) : undefined,
        };

        const result = await apiRequest(
          config,
          '/webhooks',
          {},
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          },
          fetchImpl
        );

        if (options.json) {
          stdout(JSON.stringify(result, null, 2));
          return;
        }

        stdout(chalk.green(`\n✅ Webhook successfully created with ID ${chalk.bold(result.id)}!`));
        stdout(chalk.gray(`Subscribed URL: ${chalk.cyan(url)}`));
      } catch (err) {
        handleError(err);
      }
    });

  webhooks
    .command('delete <id>')
    .description('Delete a webhook subscription')
    .option('-s, --secret <secret>', `Secret the webhook was created with (or set ${SECRET_ENV})`)
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (id, options, cmd) => {
      try {
        const config = getConfig(cmd);
        const result = await apiRequest(
          config,
          `/webhooks/${id}`,
          {},
          { method: 'DELETE', headers: secretHeaders(options) },
          fetchImpl
        );

        if (options.json) {
          stdout(JSON.stringify(result, null, 2));
          return;
        }

        stdout(chalk.green(`\n✅ Webhook ID ${chalk.bold(id)} successfully deleted.`));
      } catch (err) {
        handleError(err);
      }
    });

  return program;
}
