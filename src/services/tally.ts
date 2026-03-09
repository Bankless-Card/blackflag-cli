import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';
import { normalize } from 'viem/ens';
import { config } from '../config.js';
import type { TallyRecipient, TallyFormResponse, TallyQuestion, TallyResponse } from '../types/index.js';

// Create a client for ENS resolution (ENS is on mainnet)
const ensClient = createPublicClient({
  chain: mainnet,
  transport: http(),
});

// Resolve ENS name to address
async function resolveEnsName(ensName: string): Promise<string | null> {
  try {
    const address = await ensClient.getEnsAddress({
      name: normalize(ensName),
    });
    return address;
  } catch (error) {
    console.warn(`Failed to resolve ENS name "${ensName}":`, error);
    return null;
  }
}

// Check if string looks like an ENS name
function isEnsName(value: string): boolean {
  return value.includes('.') && (value.endsWith('.eth') || value.endsWith('.base.eth'));
}

const TALLY_API_BASE = 'https://api.tally.so';

interface TallySubmissionsResponse {
  page: number;
  limit: number;
  hasMore: boolean;
  questions: TallyQuestion[];
  submissions: TallyFormResponse[];
}

async function fetchTallyAPI<T>(endpoint: string): Promise<T> {
  const response = await fetch(`${TALLY_API_BASE}${endpoint}`, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${config.tally.apiKey}`,
      'Content-Type': 'application/json',
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Tally API error: ${response.status} ${response.statusText} - ${errorText}`);
  }

  return response.json() as Promise<T>;
}

interface FormData {
  submissions: TallyFormResponse[];
  questionMap: Map<string, string>; // questionId -> title
}

export async function getFormSubmissions(): Promise<FormData> {
  const allSubmissions: TallyFormResponse[] = [];
  const questionMap = new Map<string, string>();
  let page = 1;
  let hasMorePages = true;

  while (hasMorePages) {
    const response = await fetchTallyAPI<TallySubmissionsResponse>(
      `/forms/${config.tally.formId}/submissions?page=${page}`
    );

    // Build question map from the questions array
    if (response.questions) {
      for (const q of response.questions) {
        questionMap.set(q.id, q.title);
      }
    }

    // Collect submissions
    if (response.submissions && response.submissions.length > 0) {
      allSubmissions.push(...response.submissions);
    }

    // Use hasMore from API response for pagination
    if (!response.hasMore) {
      hasMorePages = false;
    } else {
      page++;
    }
  }

  return { submissions: allSubmissions, questionMap };
}

function getAnswerByTitle(
  responses: TallyResponse[],
  questionMap: Map<string, string>,
  titlePattern: string
): string | null {
  const pattern = titlePattern.toLowerCase();

  for (const response of responses) {
    const questionTitle = questionMap.get(response.questionId);
    if (questionTitle && questionTitle.toLowerCase().includes(pattern)) {
      if (response.answer === null) {
        return null;
      }
      if (Array.isArray(response.answer)) {
        return response.answer[0] || null;
      }
      return response.answer;
    }
  }

  return null;
}

function isValidEthAddress(address: string | null): address is string {
  return address !== null && /^0x[a-fA-F0-9]{40}$/.test(address);
}

export async function parseSubmission(
  submission: TallyFormResponse,
  questionMap: Map<string, string>
): Promise<TallyRecipient | null> {
  const { responses, submittedAt } = submission;

  // Try to find recipient name - priority: Farcaster > X > LinkedIn
  const name = getAnswerByTitle(responses, questionMap, 'Farcaster handle') ||
               getAnswerByTitle(responses, questionMap, 'X handle') ||
               getAnswerByTitle(responses, questionMap, 'LinkedIn handle');

  // Try to find wallet address - use BASE ETH address if valid, otherwise try "No ENS"
  const baseEthAddress = getAnswerByTitle(responses, questionMap, 'BASE ETH address');
  const noEnsAddress = getAnswerByTitle(responses, questionMap, 'No ENS');

  let walletAddress = isValidEthAddress(baseEthAddress) ? baseEthAddress : noEnsAddress;

  if (!name) {
    console.warn(`Skipping submission missing name: ${submission.id}`);
    return null;
  }

  // If wallet address looks like ENS name, try to resolve it
  if (walletAddress && !isValidEthAddress(walletAddress) && isEnsName(walletAddress)) {
    console.log(`Resolving ENS name "${walletAddress}" for ${name}...`);
    const resolvedAddress = await resolveEnsName(walletAddress);
    if (resolvedAddress) {
      console.log(`  Resolved to: ${resolvedAddress}`);
      walletAddress = resolvedAddress;
    } else {
      console.warn(`  Failed to resolve ENS name "${walletAddress}"`);
    }
  }

  // Warn about invalid/missing wallet addresses but still include the recipient
  if (!walletAddress) {
    console.warn(`Missing wallet address for ${name} (submission ${submission.id})`);
  } else if (!isValidEthAddress(walletAddress)) {
    console.warn(`Invalid wallet address format for ${name}: ${walletAddress}`);
  }

  // Optional fields - be specific to avoid matching wrong questions
  const eventName = getAnswerByTitle(responses, questionMap, 'event called') || undefined;
  const eventDate = getAnswerByTitle(responses, questionMap, 'When was the event') || undefined;
  const location = getAnswerByTitle(responses, questionMap, 'Where was the event') || undefined;
  const attendeesStr = getAnswerByTitle(responses, questionMap, 'How many people attended');
  const attendees = attendeesStr ? (parseInt(attendeesStr, 10) || undefined) : undefined;

  // Use the wallet address if valid, otherwise use a placeholder
  const finalWalletAddress = isValidEthAddress(walletAddress)
    ? walletAddress.toLowerCase() as `0x${string}`
    : `INVALID:${walletAddress || 'missing'}` as `0x${string}`;

  return {
    name: name.trim(),
    walletAddress: finalWalletAddress,
    eventName,
    eventDate,
    submissionDate: submittedAt,
    submissionId: submission.id,
    attendees,
    location,
  };
}

const MONTH_FULL = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Parse a date string from Tally into "Mon YYYY" format (e.g., "Feb 2025").
// Returns null if the date cannot be parsed.
export function parseEventMonth(dateString: string): string | null {
  if (!dateString) return null;

  // Try ISO format: YYYY-MM or YYYY-MM-DD
  const isoMatch = dateString.match(/^(\d{4})-(\d{2})/);
  if (isoMatch) {
    const monthIndex = parseInt(isoMatch[2], 10) - 1;
    if (monthIndex >= 0 && monthIndex < 12) {
      return `${MONTH_SHORT[monthIndex]} ${isoMatch[1]}`;
    }
  }

  // Require a 4-digit year for text formats
  const yearMatch = dateString.match(/\b(20\d{2})\b/);
  if (!yearMatch) return null;
  const year = yearMatch[1];

  const lower = dateString.toLowerCase();

  // Check full month names first to avoid partial matches (e.g. "mar" in "march")
  for (let i = 0; i < MONTH_FULL.length; i++) {
    if (lower.includes(MONTH_FULL[i])) {
      return `${MONTH_SHORT[i]} ${year}`;
    }
  }

  // Check short month names with word boundaries
  for (let i = 0; i < MONTH_SHORT.length; i++) {
    const abbr = MONTH_SHORT[i].toLowerCase();
    if (new RegExp(`\\b${abbr}\\b`).test(lower)) {
      return `${MONTH_SHORT[i]} ${year}`;
    }
  }

  return null;
}

export async function fetchRecipients(): Promise<TallyRecipient[]> {
  const { submissions, questionMap } = await getFormSubmissions();

  const recipients: TallyRecipient[] = [];

  for (const submission of submissions) {
    const recipient = await parseSubmission(submission, questionMap);
    if (recipient) {
      recipients.push(recipient);
    }
  }

  return recipients;
}

export function createRecipientMap(recipients: TallyRecipient[]): Map<string, string> {
  const map = new Map<string, string>();

  for (const recipient of recipients) {
    // Store both exact name and lowercase version for flexible matching
    map.set(recipient.name, recipient.walletAddress);
    map.set(recipient.name.toLowerCase(), recipient.walletAddress);
  }

  return map;
}
