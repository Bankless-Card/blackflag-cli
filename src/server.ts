import express, { Request, Response, NextFunction } from 'express';
import { config, validateConfig } from './config.js';
import { fetchVoteData } from './services/snapshot.js';
import { fetchRecipients } from './services/tally.js';
import { calculateDisbursement, formatAllocationsSummary } from './services/calculator.js';
import { readPoolAmounts, writeAllSheets, extractMonthYear, updateSnapshotSummaryStatus } from './services/sheets.js';
import { proposeTransaction, getSafeInfo, getTokenBalances } from './services/safe.js';

const app = express();
app.use(express.json());

// Error handler middleware
function asyncHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

// Health check
app.get('/status', asyncHandler(async (_req, res) => {
  try {
    const safeInfo = await getSafeInfo();
    const balances = await getTokenBalances();

    res.json({
      status: 'ok',
      safe: {
        address: safeInfo.address,
        threshold: `${safeInfo.threshold}/${safeInfo.owners.length}`,
        nonce: safeInfo.nonce,
      },
      balances: {
        usdc: balances.usdc,
        weth: balances.weth,
      },
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}));

// Preview disbursement
app.get('/preview', asyncHandler(async (_req, res) => {
  const voteData = await fetchVoteData();
  const monthYear = extractMonthYear(voteData.proposalTitle);
  const recipients = await fetchRecipients();
  const poolAmounts = await readPoolAmounts(monthYear);
  const result = calculateDisbursement(voteData, recipients, poolAmounts);

  res.json({
    monthYear,
    proposal: result.proposal,
    date: result.date,
    poolAmounts: result.poolAmounts,
    allocations: result.allocations,
    totalAllocated: result.totalAllocated,
    summary: formatAllocationsSummary(result),
  });
}));

// Execute disbursement
app.post('/disburse', asyncHandler(async (req, res) => {
  const { dryRun = false, skipSheets = false, skipSafe = false } = req.body;

  const voteData = await fetchVoteData();
  const monthYear = extractMonthYear(voteData.proposalTitle);
  const recipients = await fetchRecipients();
  const poolAmounts = await readPoolAmounts(monthYear);
  const result = calculateDisbursement(voteData, recipients, poolAmounts);

  const actions: string[] = [];

  if (!skipSheets && !dryRun) {
    await writeAllSheets(result, monthYear);
    actions.push('sheets_updated');
  }

  let safeTxHash: string | null = null;
  if (!skipSafe && !dryRun) {
    const txResult = await proposeTransaction(result.allocations);
    safeTxHash = txResult.safeTxHash;
    actions.push('safe_proposed');

    // Update Snapshot Summary status after successful Safe tx
    await updateSnapshotSummaryStatus(monthYear, 'tx submitted');
    actions.push('snapshot_status_updated');
  }

  res.json({
    success: true,
    dryRun,
    actions,
    proposal: result.proposal,
    allocations: result.allocations,
    totalAllocated: result.totalAllocated,
    safeTxHash,
  });
}));

// Error handler
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Error:', err);
  res.status(500).json({
    status: 'error',
    message: err.message,
  });
});

const PORT = process.env.PORT || 3000;

try {
  validateConfig();
  app.listen(PORT, () => {
    console.log(`Black Flag Disbursement API running on port ${PORT}`);
    console.log(`Endpoints:`);
    console.log(`  GET  /status   - Health check and Safe status`);
    console.log(`  GET  /preview  - Preview current disbursement`);
    console.log(`  POST /disburse - Execute disbursement workflow`);
  });
} catch (error) {
  console.error('Failed to start server:', error instanceof Error ? error.message : error);
  process.exit(1);
}
