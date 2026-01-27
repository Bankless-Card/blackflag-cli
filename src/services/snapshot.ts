import { config } from '../config.js';
import type { SnapshotProposal, VoteData } from '../types/index.js';

const PROPOSALS_QUERY = `
  query Proposals($space: String!, $first: Int!) {
    proposals(
      first: $first,
      skip: 0,
      where: { space: $space },
      orderBy: "created",
      orderDirection: desc
    ) {
      id
      title
      link
      choices
      scores
      scores_total
      state
      created
      end
    }
  }
`;

interface GraphQLResponse {
  data?: {
    proposals: SnapshotProposal[];
  };
  errors?: Array<{ message: string }>;
}

async function queryGraphQL<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const response = await fetch(config.snapshot.graphqlUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(`Snapshot API error: ${response.status} ${response.statusText}`);
  }

  const result = await response.json() as GraphQLResponse;

  if (result.errors) {
    throw new Error(`GraphQL errors: ${result.errors.map(e => e.message).join(', ')}`);
  }

  return result as T;
}

export async function getLatestProposal(): Promise<SnapshotProposal | null> {
  const result = await queryGraphQL<GraphQLResponse>(PROPOSALS_QUERY, {
    space: config.snapshot.space,
    first: 1,
  });

  const proposals = result.data?.proposals || [];
  return proposals.length > 0 ? proposals[0] : null;
}

export async function getProposals(count: number = 10): Promise<SnapshotProposal[]> {
  const result = await queryGraphQL<GraphQLResponse>(PROPOSALS_QUERY, {
    space: config.snapshot.space,
    first: count,
  });

  return result.data?.proposals || [];
}

export async function getLatestClosedProposal(): Promise<SnapshotProposal | null> {
  const result = await queryGraphQL<GraphQLResponse>(PROPOSALS_QUERY, {
    space: config.snapshot.space,
    first: 10,
  });

  const proposals = result.data?.proposals || [];
  return proposals.find(p => p.state === 'closed') || null;
}

export function extractVoteData(proposal: SnapshotProposal): VoteData {
  const votesByChoice = new Map<string, number>();

  for (let i = 0; i < proposal.choices.length; i++) {
    const choice = proposal.choices[i];
    const score = proposal.scores[i] || 0;
    votesByChoice.set(choice, score);
  }

  return {
    proposalId: proposal.id,
    proposalTitle: proposal.title,
    proposalLink: proposal.link || `https://snapshot.org/#/${config.snapshot.space}/proposal/${proposal.id}`,
    votesByChoice,
    totalVotes: proposal.scores_total,
  };
}

export async function fetchVoteData(): Promise<VoteData> {
  const proposal = await getLatestClosedProposal();

  if (!proposal) {
    throw new Error(`No closed proposals found in ${config.snapshot.space} space`);
  }

  return extractVoteData(proposal);
}
