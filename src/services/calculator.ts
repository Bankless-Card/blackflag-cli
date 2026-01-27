import type { VoteData, TallyRecipient, PoolAmounts, Allocation, DisbursementResult } from '../types/index.js';

export interface MatchResult {
  matched: Array<{
    choice: string;
    recipient: TallyRecipient;
    votes: number;
  }>;
  unmatched: {
    choices: string[];
    recipients: string[];
  };
}

function normalizeString(str: string): string {
  return str.toLowerCase().trim().replace(/\s+/g, ' ');
}

export function matchRecipientsToChoices(
  voteData: VoteData,
  recipients: TallyRecipient[]
): MatchResult {
  const matched: MatchResult['matched'] = [];
  const unmatchedChoices: string[] = [];
  const matchedRecipientIds = new Set<string>();

  // Create a map of normalized event names for matching
  const recipientsByEventName = new Map<string, TallyRecipient>();
  for (const recipient of recipients) {
    if (recipient.eventName) {
      recipientsByEventName.set(normalizeString(recipient.eventName), recipient);
    }
  }

  // Try to match each Snapshot choice to a Tally recipient by event name
  for (const [choice, votes] of voteData.votesByChoice) {
    const normalizedChoice = normalizeString(choice);

    // Try exact match first
    let matchedRecipient = recipientsByEventName.get(normalizedChoice);

    // If no exact match, try partial matching
    if (!matchedRecipient) {
      for (const [normalizedEventName, recipient] of recipientsByEventName) {
        if (normalizedChoice.includes(normalizedEventName) || normalizedEventName.includes(normalizedChoice)) {
          matchedRecipient = recipient;
          break;
        }
      }
    }

    if (matchedRecipient) {
      matched.push({
        choice,
        recipient: matchedRecipient,
        votes,
      });
      // Use a unique ID to track matched recipients (event name + wallet)
      matchedRecipientIds.add(`${matchedRecipient.eventName}-${matchedRecipient.walletAddress}`);
    } else {
      unmatchedChoices.push(choice);
    }
  }

  // Find unmatched recipients
  const unmatchedRecipients = recipients
    .filter(r => !matchedRecipientIds.has(`${r.eventName}-${r.walletAddress}`))
    .map(r => r.eventName || r.name);

  return {
    matched,
    unmatched: {
      choices: unmatchedChoices,
      recipients: unmatchedRecipients,
    },
  };
}

export function calculateAllocations(
  matchResult: MatchResult,
  poolAmounts: PoolAmounts,
  totalVotes: number
): Allocation[] {
  const allocations: Allocation[] = [];

  for (const match of matchResult.matched) {
    const votePercentage = totalVotes > 0 ? (match.votes / totalVotes) * 100 : 0;

    // Calculate amounts based on vote percentage
    const usdcAmount = (match.votes / totalVotes) * poolAmounts.usdc;
    const wethAmount = (match.votes / totalVotes) * poolAmounts.weth;

    allocations.push({
      recipient: match.choice, // Use the Snapshot choice name as the event name
      recipientName: match.recipient.name, // Use the Tally name as the host name
      address: match.recipient.walletAddress,
      votes: match.votes,
      votePercentage,
      usdcAmount: Math.floor(usdcAmount * 100) / 100, // Round to 2 decimal places
      wethAmount: Math.floor(wethAmount * 1e6) / 1e6, // Round to 6 decimal places for WETH
    });
  }

  // Sort by votes descending
  allocations.sort((a, b) => b.votes - a.votes);

  return allocations;
}

export function calculateDisbursement(
  voteData: VoteData,
  recipients: TallyRecipient[],
  poolAmounts: PoolAmounts
): DisbursementResult {
  const matchResult = matchRecipientsToChoices(voteData, recipients);

  if (matchResult.unmatched.choices.length > 0) {
    console.warn('Unmatched Snapshot choices:', matchResult.unmatched.choices);
  }

  if (matchResult.unmatched.recipients.length > 0) {
    console.warn('Unmatched Tally recipients:', matchResult.unmatched.recipients);
  }

  const allocations = calculateAllocations(matchResult, poolAmounts, voteData.totalVotes);

  const totalAllocated = allocations.reduce(
    (acc, a) => ({
      usdc: acc.usdc + a.usdcAmount,
      weth: acc.weth + a.wethAmount,
    }),
    { usdc: 0, weth: 0 }
  );

  return {
    proposal: {
      id: voteData.proposalId,
      title: voteData.proposalTitle,
      link: voteData.proposalLink,
    },
    date: new Date().toISOString().split('T')[0],
    poolAmounts,
    allocations,
    totalAllocated,
  };
}

export function formatAllocationsSummary(result: DisbursementResult): string {
  const lines: string[] = [
    '═══════════════════════════════════════════════════════════════',
    '                    DISBURSEMENT SUMMARY',
    '═══════════════════════════════════════════════════════════════',
    '',
    `Proposal: ${result.proposal.title}`,
    `Link: ${result.proposal.link}`,
    `Date: ${result.date}`,
    '',
    `Pool Amounts: ${result.poolAmounts.usdc} USDC | ${result.poolAmounts.weth} WETH`,
    '',
    '───────────────────────────────────────────────────────────────',
    'ALLOCATIONS',
    '───────────────────────────────────────────────────────────────',
    '',
  ];

  for (const allocation of result.allocations) {
    lines.push(`${allocation.recipient}`);
    lines.push(`  Votes: ${allocation.votes.toFixed(2)} (${allocation.votePercentage.toFixed(2)}%)`);
    lines.push(`  USDC: ${allocation.usdcAmount.toFixed(2)}`);
    lines.push(`  WETH: ${allocation.wethAmount.toFixed(6)}`);
    lines.push(`  Address: ${allocation.address}`);
    lines.push('');
  }

  lines.push('───────────────────────────────────────────────────────────────');
  lines.push(`Total Allocated: ${result.totalAllocated.usdc.toFixed(2)} USDC | ${result.totalAllocated.weth.toFixed(6)} WETH`);
  lines.push('═══════════════════════════════════════════════════════════════');

  return lines.join('\n');
}
