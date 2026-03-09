#!/usr/bin/env node
import { Command } from 'commander';
import * as readline from 'readline';
import { formatUnits } from 'viem';
import { config, validateConfig } from './config.js';
import { fetchVoteData, getLatestProposal } from './services/snapshot.js';
import { fetchRecipients, getFormSubmissions, parseSubmission, parseEventMonth } from './services/tally.js';
import { calculateDisbursement, formatAllocationsSummary, matchRecipientsToChoices, calculateAllocations } from './services/calculator.js';
import {
  readPoolAmounts,
  writeAllSheets,
  writeAccounting,
  readAllocationsFromSheet,
  extractMonthYear,
  updateSnapshotSummaryStatus,
  readSnapshotSummaryStatus,
  writeYieldToSnapshotSummary,
  readEventSubmissionIds,
  writeEventsToSheet,
  readEventsFromSheet,
  updateEventCalculations,
  readCalculatedAllocations,
} from './services/sheets.js';
import { proposeTransaction, proposeSafeTransactions, getSafeInfo, getTokenBalances } from './services/safe.js';
import { getVaultYieldInfo, buildWithdrawTransactions, formatYieldSummary } from './services/vault.js';
import type { DisbursementResult, EventRecord } from './types/index.js';

const program = new Command();

program
  .name('blackflag-disburse')
  .description('Black Flag Monthly Disbursement Automation')
  .version('1.0.0');

// ── Utilities ────────────────────────────────────────────────────────────────

function getPreviousMonthYear(): string {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[prev.getMonth()]} ${prev.getFullYear()}`;
}

function askConfirmation(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
}

interface FetchResult {
  result: DisbursementResult;
  monthYear: string;
}

async function fetchAndCalculate(): Promise<FetchResult> {
  console.log('Fetching vote data from Snapshot...');
  const voteData = await fetchVoteData();
  console.log(`Found proposal: ${voteData.proposalTitle}`);

  const monthYear = extractMonthYear(voteData.proposalTitle);
  console.log(`Extracted month/year: ${monthYear}`);

  console.log('\nFetching recipient addresses from Tally...');
  const recipients = await fetchRecipients();
  console.log(`Found ${recipients.length} recipients`);

  console.log('\nReading pool amounts from Google Sheets...');
  const poolAmounts = await readPoolAmounts(monthYear);
  console.log(`Pool: ${poolAmounts.usdc} USDC, ${poolAmounts.weth} WETH`);

  console.log('\nCalculating allocations...');
  const result = calculateDisbursement(voteData, recipients, poolAmounts);

  return { result, monthYear };
}

// ── Phase 1: withdraw-yield ──────────────────────────────────────────────────

program
  .command('withdraw-yield')
  .description('Phase 1 — Withdraw yield from vaults and record in Snapshot Summary')
  .option('--dry-run', 'Show yield info without proposing transactions')
  .action(async (options) => {
    try {
      validateConfig();

      const monthYear = getPreviousMonthYear();

      // Idempotency: abort if yield TX already submitted for this month
      const currentStatus = await readSnapshotSummaryStatus(monthYear);
      if (currentStatus.toLowerCase().includes('yield tx submitted')) {
        console.log(`Yield TX already submitted for ${monthYear} (status: "${currentStatus}"). Aborting.`);
        return;
      }

      console.log('Fetching vault yield info...\n');
      const vaults = await getVaultYieldInfo();
      console.log(formatYieldSummary(vaults));

      const transactions = buildWithdrawTransactions(vaults);

      if (transactions.length === 0) {
        console.log('No yield available to withdraw.');
        return;
      }

      // Extract formatted yield amounts for the sheet
      const usdcVault = vaults.find(v => v.symbol === 'USDC');
      const wethVault = vaults.find(v => v.symbol === 'WETH');
      const usdcAmount = usdcVault ? formatUnits(usdcVault.yieldToWithdraw, usdcVault.decimals) : '0';
      const wethAmount = wethVault ? formatUnits(wethVault.yieldToWithdraw, wethVault.decimals) : '0';

      if (options.dryRun) {
        console.log(`[DRY RUN] Would propose ${transactions.length} withdrawal transaction(s)`);
        console.log(`[DRY RUN] Would write to Snapshot Summary: ${monthYear} — USDC: ${usdcAmount}, WETH: ${wethAmount}`);
        return;
      }

      // Pre-write yield info to Snapshot Summary before asking for confirmation
      console.log(`\nWriting yield info to Snapshot Summary for ${monthYear}...`);
      await writeYieldToSnapshotSummary(monthYear, usdcAmount, wethAmount, 'yield pending');
      console.log(`\nNOTE: Open the sheet and edit columns D & E to set the 90% disbursement amounts before running Phase 4 (calculate).`);

      const confirmed = await askConfirmation('\nPropose withdrawal transactions to Safe? (y/n) ');
      if (!confirmed) {
        console.log('Aborted.');
        return;
      }

      console.log('\nProposing Safe transaction...');
      const txResult = await proposeSafeTransactions(transactions);
      console.log(`\nTransaction proposed!`);
      console.log(`Safe TX Hash: ${txResult.safeTxHash}`);
      console.log(`Transactions: ${txResult.transactionCount}`);

      // Post-TX: mark yield as submitted
      await updateSnapshotSummaryStatus(monthYear, 'yield tx submitted');

      process.exit(0);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// ── Phase 2: fetch-events ────────────────────────────────────────────────────

program
  .command('fetch-events')
  .description('Phase 2 — Fetch Tally event submissions and write to Events tab')
  .option('--month <monthYear>', 'Target month, e.g. "Feb 2025" (defaults to previous calendar month)')
  .action(async (options) => {
    try {
      validateConfig();

      const targetMonth: string = options.month || getPreviousMonthYear();
      console.log(`Fetching events for: ${targetMonth}`);

      console.log('\nFetching submissions from Tally...');
      const { submissions, questionMap } = await getFormSubmissions();
      console.log(`Total submissions: ${submissions.length}`);

      // Get existing submission IDs for idempotency
      console.log('\nReading existing submission IDs from Events tab...');
      const existingIds = await readEventSubmissionIds();
      console.log(`Existing IDs in sheet: ${existingIds.size}`);

      // Parse submissions and filter to target month
      const newEvents: EventRecord[] = [];
      let alreadyExistsCount = 0;
      let skippedCount = 0;
      const monthCounts = new Map<string, number>(); // for diagnostics

      for (const submission of submissions) {
        // Skip before any expensive work (ENS resolution, etc.)
        if (existingIds.has(submission.id)) {
          alreadyExistsCount++;
          continue;
        }

        const recipient = await parseSubmission(submission, questionMap);
        if (!recipient) {
          skippedCount++;
          continue;
        }

        if (!recipient.eventDate) {
          console.warn(`Skipping submission ${submission.id}: no event date`);
          skippedCount++;
          continue;
        }

        const eventMonth = parseEventMonth(recipient.eventDate);
        if (!eventMonth) {
          console.warn(`Skipping submission ${submission.id}: could not parse event date "${recipient.eventDate}"`);
          skippedCount++;
          continue;
        }

        monthCounts.set(eventMonth, (monthCounts.get(eventMonth) ?? 0) + 1);

        if (eventMonth.toLowerCase() !== targetMonth.toLowerCase()) continue;

        newEvents.push({
          month: eventMonth,
          attendees: recipient.attendees ?? 0,
          host: recipient.name,
          location: recipient.location ?? '',
          eventName: recipient.eventName ?? '',
          walletAddress: recipient.walletAddress,
          submissionId: submission.id,
          status: '',
        });
      }

      if (newEvents.length > 0) {
        console.log(`\nWriting ${newEvents.length} new event(s) to Events tab...`);
        await writeEventsToSheet(newEvents);
        console.log('Done.');
      }

      console.log(`\nSummary for ${targetMonth}:`);
      console.log(`  Added:           ${newEvents.length}`);
      console.log(`  Already existed: ${alreadyExistsCount}`);
      if (skippedCount > 0) console.log(`  Skipped/invalid: ${skippedCount}`);

      if (newEvents.length === 0 && alreadyExistsCount === 0 && monthCounts.size > 0) {
        console.log(`\nNo submissions found for "${targetMonth}". Months present in Tally:`);
        for (const [month, count] of [...monthCounts.entries()].sort()) {
          console.log(`  ${month}: ${count} submission(s)`);
        }
      }
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// ── Phase 4: calculate ───────────────────────────────────────────────────────

program
  .command('calculate')
  .description('Phase 4 — Calculate vote allocations and write to Events tab columns I–K')
  .option('--month <monthYear>', 'Target month, e.g. "Feb 2025" (defaults to latest closed Snapshot proposal)')
  .action(async (options) => {
    try {
      validateConfig();

      // Determine monthYear
      let monthYear: string;
      if (options.month) {
        monthYear = options.month as string;
      } else {
        console.log('Fetching latest Snapshot proposal to determine month...');
        const voteData = await fetchVoteData();
        monthYear = extractMonthYear(voteData.proposalTitle);
        console.log(`Detected month: ${monthYear} (from "${voteData.proposalTitle}")`);
      }

      // Fetch vote data for the proposal matching this month
      console.log('\nFetching vote data from Snapshot...');
      const voteData = await fetchVoteData();

      // Read events from sheet
      console.log(`\nReading events from Events tab for ${monthYear}...`);
      const events = await readEventsFromSheet(monthYear);
      if (events.length === 0) {
        console.error(`No events found for "${monthYear}" in the Events tab. Run fetch-events first.`);
        process.exit(1);
      }
      console.log(`Found ${events.length} active event(s)`);

      // Read pool amounts from Snapshot Summary
      console.log('\nReading pool amounts from Snapshot Summary...');
      const poolAmounts = await readPoolAmounts(monthYear);
      console.log(`Pool: ${poolAmounts.usdc} USDC, ${poolAmounts.weth} WETH`);

      // Build TallyRecipient objects from event records for matching
      const recipients = events.map(e => ({
        name: e.host,
        walletAddress: e.walletAddress as `0x${string}`,
        eventName: e.eventName,
        submissionDate: '',
      }));

      // Build event name → EventRecord map for post-match lookup
      const eventByName = new Map<string, EventRecord>();
      for (const e of events) {
        eventByName.set(e.eventName.toLowerCase().trim(), e);
      }

      // Match Snapshot choices to events
      const matchResult = matchRecipientsToChoices(voteData, recipients);

      if (matchResult.unmatched.choices.length > 0) {
        console.warn('\nUnmatched Snapshot choices:', matchResult.unmatched.choices);
      }
      if (matchResult.unmatched.recipients.length > 0) {
        console.warn('Unmatched events (not in Snapshot):', matchResult.unmatched.recipients);
      }

      if (matchResult.matched.length === 0) {
        console.error('No matches found between Snapshot choices and Events tab entries. Aborting.');
        process.exit(1);
      }

      // Idempotency: warn if any matched events already have calculated data
      const alreadyCalculated = matchResult.matched.some(m => {
        const event = eventByName.get(m.recipient.eventName?.toLowerCase().trim() ?? '');
        return event && (event.votePercent !== undefined || event.usdcAmount !== undefined);
      });

      if (alreadyCalculated) {
        console.warn('\nWARNING: Some events already have calculated values (columns I–K).');
        const confirmed = await askConfirmation('Overwrite existing calculations? (y/n) ');
        if (!confirmed) {
          console.log('Aborted.');
          return;
        }
      }

      // Calculate allocations
      const allocations = calculateAllocations(matchResult, poolAmounts, voteData.totalVotes);

      console.log('\nCalculated allocations:');
      for (const a of allocations) {
        console.log(`  ${a.recipient}: ${a.votePercentage.toFixed(2)}% — ${a.usdcAmount.toFixed(2)} USDC / ${a.wethAmount.toFixed(6)} WETH`);
      }

      // Write back to Events tab
      console.log('\nUpdating Events tab columns I–K...');
      let updatedCount = 0;
      for (const allocation of allocations) {
        // Find the event record by matching recipient eventName to allocation.recipient (Snapshot choice)
        let event: EventRecord | undefined;
        for (const e of events) {
          const normalizedEvent = e.eventName.toLowerCase().trim().replace(/\s+/g, ' ');
          const normalizedChoice = allocation.recipient.toLowerCase().trim().replace(/\s+/g, ' ');
          if (normalizedEvent === normalizedChoice ||
              normalizedEvent.includes(normalizedChoice) ||
              normalizedChoice.includes(normalizedEvent)) {
            event = e;
            break;
          }
        }

        if (!event || event.rowIndex === undefined) {
          console.warn(`Could not find row index for event "${allocation.recipient}" — skipping`);
          continue;
        }

        await updateEventCalculations(event.rowIndex, allocation.votePercentage, allocation.usdcAmount, allocation.wethAmount);
        updatedCount++;
      }

      console.log(`\nUpdated ${updatedCount} row(s) in Events tab.`);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// ── Phase 5: disburse ────────────────────────────────────────────────────────

program
  .command('disburse')
  .description('Phase 5 — Read calculated allocations from Events tab and propose Safe TX')
  .option('--dry-run', 'Show allocations without proposing Safe transaction')
  .action(async (options) => {
    try {
      validateConfig();

      // Determine monthYear from latest Snapshot proposal
      console.log('Fetching latest Snapshot proposal to determine month...');
      const voteData = await fetchVoteData();
      const monthYear = extractMonthYear(voteData.proposalTitle);
      console.log(`Month/Year: ${monthYear}`);

      // Idempotency: abort if TX already submitted
      const currentStatus = await readSnapshotSummaryStatus(monthYear);
      if (currentStatus.toLowerCase() === 'tx submitted') {
        console.log(`Disbursement TX already submitted for ${monthYear} (status: "${currentStatus}"). Aborting.`);
        return;
      }

      // Read calculated allocations from Events tab
      console.log(`\nReading calculated allocations from Events tab for ${monthYear}...`);
      const allocations = await readCalculatedAllocations(monthYear);

      if (allocations.length === 0) {
        console.error(`No calculated allocations found for "${monthYear}". Run 'calculate' first.`);
        process.exit(1);
      }

      console.log(`\nFound ${allocations.length} allocation(s):`);
      let totalUsdc = 0, totalWeth = 0;
      for (const a of allocations) {
        console.log(`  ${a.recipient} (${a.recipientName}): ${a.votePercentage.toFixed(2)}% — ${a.usdcAmount.toFixed(2)} USDC / ${a.wethAmount.toFixed(6)} WETH`);
        totalUsdc += a.usdcAmount;
        totalWeth += a.wethAmount;
      }
      console.log(`\n  Total: ${totalUsdc.toFixed(2)} USDC / ${totalWeth.toFixed(6)} WETH`);

      console.log('\nUpdating Accounting sheet...');
      await writeAccounting(allocations);
      console.log('Accounting sheet updated.');

      if (options.dryRun) {
        console.log('\n[DRY RUN] Skipping Safe transaction proposal');
        return;
      }

      console.log('\nProposing Safe transaction...');
      const txResult = await proposeTransaction(allocations);
      console.log(`\nTransaction proposed!`);
      console.log(`Safe TX Hash: ${txResult.safeTxHash}`);
      console.log(`Transactions: ${txResult.transactionCount}`);

      // Update Snapshot Summary status
      await updateSnapshotSummaryStatus(monthYear, 'tx submitted');

      console.log('\nDisbursement workflow complete!');
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

// ── Legacy commands ──────────────────────────────────────────────────────────

program
  .command('preview')
  .description('Fetch all data, calculate allocations, show summary (no writes)')
  .action(async () => {
    try {
      validateConfig();
      const { result } = await fetchAndCalculate();
      console.log('\n' + formatAllocationsSummary(result));
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program
  .command('run')
  .description('Full execution: fetch -> calculate -> update sheets -> propose to Safe')
  .option('--dry-run', 'Skip Safe transaction proposal')
  .action(async (options) => {
    try {
      validateConfig();

      const { result, monthYear } = await fetchAndCalculate();
      console.log('\n' + formatAllocationsSummary(result));

      console.log('\nUpdating Google Sheets...');
      await writeAllSheets(result, monthYear);
      console.log('Sheets updated successfully');

      if (options.dryRun) {
        console.log('\n[DRY RUN] Skipping Safe transaction proposal');
      } else {
        console.log('\nProposing Safe transaction...');
        const txResult = await proposeTransaction(result.allocations);
        console.log(`\nTransaction proposed!`);
        console.log(`Safe TX Hash: ${txResult.safeTxHash}`);
        console.log(`Transactions: ${txResult.transactionCount}`);

        await updateSnapshotSummaryStatus(monthYear, 'tx submitted');
      }

      console.log('\nDisbursement workflow complete!');
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program
  .command('sheets-only')
  .description('Only update Google Sheets (skip Safe proposal)')
  .action(async () => {
    try {
      validateConfig();

      const { result, monthYear } = await fetchAndCalculate();
      console.log('\n' + formatAllocationsSummary(result));

      console.log('\nUpdating Google Sheets...');
      await writeAllSheets(result, monthYear);
      console.log('Sheets updated successfully!');
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program
  .command('safe-only')
  .description('Only propose Safe transaction (read allocations from sheet)')
  .action(async () => {
    try {
      validateConfig();

      console.log('Fetching vote data from Snapshot...');
      const voteData = await fetchVoteData();
      const monthYear = extractMonthYear(voteData.proposalTitle);
      console.log(`Month/Year: ${monthYear}`);

      console.log('\nReading allocations from Google Sheets...');
      const allocations = await readAllocationsFromSheet();
      console.log(`Found ${allocations.length} allocations`);

      console.log('\nProposing Safe transaction...');
      const txResult = await proposeTransaction(allocations);
      console.log(`\nTransaction proposed!`);
      console.log(`Safe TX Hash: ${txResult.safeTxHash}`);
      console.log(`Transactions: ${txResult.transactionCount}`);

      await updateSnapshotSummaryStatus(monthYear, 'tx submitted');
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program
  .command('status')
  .description('Show current status of Snapshot, Tally, and Safe')
  .action(async () => {
    try {
      validateConfig();

      console.log('Checking Snapshot...');
      const proposal = await getLatestProposal();
      if (proposal) {
        console.log(`Latest proposal: ${proposal.title}`);
        console.log(`State: ${proposal.state}`);
        console.log(`Choices: ${proposal.choices.length}`);
      } else {
        console.log('No proposals found');
      }

      console.log('\nChecking Tally...');
      const recipients = await fetchRecipients();
      console.log(`Recipients: ${recipients.length}`);

      console.log('\nChecking Safe...');
      const safeInfo = await getSafeInfo();
      console.log(`Address: ${safeInfo.address}`);
      console.log(`Threshold: ${safeInfo.threshold}/${safeInfo.owners.length}`);
      console.log(`Nonce: ${safeInfo.nonce}`);

      console.log('\nToken balances:');
      const balances = await getTokenBalances();
      console.log(`USDC: ${balances.usdc}`);
      console.log(`WETH: ${balances.weth}`);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program.parse();
