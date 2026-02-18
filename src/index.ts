#!/usr/bin/env node
import { Command } from 'commander';
import * as readline from 'readline';
import { config, validateConfig } from './config.js';
import { fetchVoteData, getLatestProposal } from './services/snapshot.js';
import { fetchRecipients } from './services/tally.js';
import { calculateDisbursement, formatAllocationsSummary } from './services/calculator.js';
import { readPoolAmounts, writeAllSheets, readAllocationsFromSheet, extractMonthYear, updateSnapshotSummaryStatus } from './services/sheets.js';
import { proposeTransaction, proposeSafeTransactions, getSafeInfo, getTokenBalances } from './services/safe.js';
import { getVaultYieldInfo, buildWithdrawTransactions, formatYieldSummary } from './services/vault.js';
import type { DisbursementResult } from './types/index.js';

const program = new Command();

program
  .name('blackflag-disburse')
  .description('Black Flag Monthly Disbursement Automation')
  .version('1.0.0');

interface FetchResult {
  result: DisbursementResult;
  monthYear: string;
}

async function fetchAndCalculate(): Promise<FetchResult> {
  console.log('Fetching vote data from Snapshot...');
  const voteData = await fetchVoteData();
  console.log(`Found proposal: ${voteData.proposalTitle}`);

  // Extract month/year from proposal title for pool amounts lookup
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

        // Update Snapshot Summary status after successful Safe tx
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

      // Get month/year from current Snapshot proposal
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

      // Update Snapshot Summary status after successful Safe tx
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

function askConfirmation(question: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
}

program
  .command('withdraw-yield')
  .description('Withdraw accumulated yield from PoolTogether vaults')
  .option('--dry-run', 'Show yield info without proposing transactions')
  .action(async (options) => {
    try {
      validateConfig();

      console.log('Fetching vault yield info...\n');
      const vaults = await getVaultYieldInfo();

      console.log(formatYieldSummary(vaults));

      const transactions = buildWithdrawTransactions(vaults);

      if (transactions.length === 0) {
        console.log('No yield available to withdraw.');
        return;
      }

      if (options.dryRun) {
        console.log(`[DRY RUN] Would propose ${transactions.length} withdrawal transaction(s)`);
        return;
      }

      const confirmed = await askConfirmation('Propose withdrawal transactions to Safe? (y/n) ');
      if (!confirmed) {
        console.log('Aborted.');
        return;
      }

      console.log('\nProposing Safe transaction...');
      const txResult = await proposeSafeTransactions(transactions);
      console.log(`\nTransaction proposed!`);
      console.log(`Safe TX Hash: ${txResult.safeTxHash}`);
      console.log(`Transactions: ${txResult.transactionCount}`);
      process.exit(0);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

program.parse();
