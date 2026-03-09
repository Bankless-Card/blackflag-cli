export interface SnapshotProposal {
  id: string;
  title: string;
  link: string;
  choices: string[];
  scores: number[];
  scores_total: number;
  state: string;
  created: number;
  end: number;
}

export interface VoteData {
  proposalId: string;
  proposalTitle: string;
  proposalLink: string;
  votesByChoice: Map<string, number>;
  totalVotes: number;
}

export interface TallyRecipient {
  name: string;
  walletAddress: string;
  eventName?: string;
  eventDate?: string;
  submissionDate: string;
  submissionId?: string;
  attendees?: number;
  location?: string;
}

export interface EventRecord {
  month: string;           // Col A — "Feb 2025"
  attendees: number;       // Col B
  host: string;            // Col C — Farcaster handle
  location: string;        // Col D
  eventName: string;       // Col E
  walletAddress: string;   // Col F
  submissionId: string;    // Col G
  status: string;          // Col H — blank = active, "disqualified" = excluded
  votePercent?: number;    // Col I — calculated in Phase 4
  usdcAmount?: number;     // Col J — calculated in Phase 4
  wethAmount?: number;     // Col K — calculated in Phase 4
  rowIndex?: number;       // 1-indexed sheet row (set when reading from sheet)
}

export interface PoolAmounts {
  usdc: number;
  weth: number;
}

export interface Allocation {
  recipient: string;      // Event name (from Snapshot)
  recipientName: string;  // Host name (from Tally)
  address: string;
  votes: number;
  votePercentage: number;
  usdcAmount: number;
  wethAmount: number;
}

export interface DisbursementResult {
  proposal: {
    id: string;
    title: string;
    link: string;
  };
  date: string;
  poolAmounts: PoolAmounts;
  allocations: Allocation[];
  totalAllocated: {
    usdc: number;
    weth: number;
  };
}

export interface SafeTransactionResult {
  safeTxHash: string;
  safeAddress: string;
  transactionCount: number;
}

export interface TallyFormResponse {
  id: string;
  formId: string;
  submittedAt: string;
  createdAt: string;
  responses: TallyResponse[];
}

export interface TallyResponse {
  id: string;
  questionId: string;
  answer: string | string[] | null;
}

export interface TallyQuestion {
  id: string;
  title: string;
  type: string;
}
