# Black Flag Monthly Disbursement Automation

Automate the monthly workflow of withdrawing vault yield, collecting event submissions, processing Snapshot votes, and proposing Safe multisig transactions for USDC and WETH disbursements to event hosts on Base.

## Architecture

```
┌──────────────────┐    ┌─────────────────┐    ┌─────────────────────┐
│  PoolTogether    │    │   Tally.so API  │    │   Snapshot API      │
│  Vaults (Base)  │    │  (form data)    │    │   (GraphQL)         │
└────────┬─────────┘    └────────┬────────┘    └──────────┬──────────┘
         │                       │                         │
         ▼                       ▼                         ▼
   Phase 1: withdraw-yield  Phase 2: fetch-events    Phase 4: calculate
         │                       │                         │
         └───────────────────────┴─────────────────────────┘
                                 │
                                 ▼
                      ┌─────────────────────┐
                      │   Google Sheets     │  ← canonical data store
                      │   (Events tab)      │
                      └──────────┬──────────┘
                                 │
                                 ▼
                         Phase 5: disburse
                                 │
                                 ▼
                      ┌─────────────────────┐
                      │  Safe TX API        │
                      │  (Base)             │
                      └─────────────────────┘
```

Google Sheets is the canonical data store between phases. Each phase is independently runnable and idempotent.

## Setup

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment

```bash
cp .env.example .env
```

### 3. Required Credentials

#### Google Sheets Service Account

1. Go to [Google Cloud Console](https://console.cloud.google.com)
2. Create a new project or select existing
3. Enable Google Sheets API
4. Create Service Account (IAM & Admin → Service Accounts)
5. Download JSON key file
6. Share the spreadsheet with the service account email (Editor access)
7. Copy the `client_email` and `private_key` from the JSON to your `.env`

#### Tally.so API Key

1. Go to [Tally.so](https://tally.so) → Settings → Integrations
2. Generate an API key
3. Note the form ID from your form URL: `tally.so/r/{FORM_ID}`

#### WalletConnect

- A WalletConnect project ID is required for Safe transaction signing
- Create a project at [cloud.walletconnect.com](https://cloud.walletconnect.com)

### 4. Google Sheets Setup

Your spreadsheet needs these tabs:

- **Snapshot Summary** — one row per month, used by Phase 1 and Phase 5
  - Col B: status (`yield pending` → `yield tx submitted` → `tx submitted`)
  - Col C: month/year (e.g., `Jan 2026`)
  - Col D: USDC disbursement amount *(edit manually to set the 90% amount before Phase 4)*
  - Col E: WETH disbursement amount *(edit manually to set the 90% amount before Phase 4)*

- **Events** — one row per submitted event, written by Phase 2, updated by Phase 4
  - Col A: Month (e.g., `Jan 2026`)
  - Col B: Attendees
  - Col C: Host (Farcaster handle)
  - Col D: Location
  - Col E: Event name
  - Col F: Wallet address
  - Col G: Submission ID *(used for idempotency — do not edit)*
  - Col H: Status *(leave blank for active; set to `disqualified` to exclude from disbursement)*
  - Col I: Vote % *(written by Phase 4)*
  - Col J: USDC amount *(written by Phase 4)*
  - Col K: WETH amount *(written by Phase 4)*

## Monthly Workflow

### Phase 1 — Withdraw Yield

Fetches yield from PoolTogether vaults and proposes a Safe withdrawal transaction. Writes raw yield amounts to the Snapshot Summary tab.

```bash
npm run withdraw-yield

# Preview without proposing a transaction
npm run withdraw-yield -- --dry-run
```

After this runs, **manually edit columns D & E** in the Snapshot Summary tab to set the 90% disbursement amounts before running Phase 4.

**Idempotent:** aborts if `yield tx submitted` is already recorded for the current month.

---

### Phase 2 — Fetch Events

Fetches event submissions from Tally and writes them to the Events tab (columns A–H).

```bash
npm run fetch-events

# Target a specific month (defaults to previous calendar month)
npm run fetch-events -- --month "Jan 2026"
```

After this runs, review the Events tab and set column H to `disqualified` for any events to exclude.

**Idempotent:** skips submissions whose ID (column G) is already present in the sheet.

---

### Phase 3 — Snapshot Vote

Create the Snapshot proposal manually. The vote choices should match the event names in column E of the Events tab.

---

### Phase 4 — Calculate Allocations

Fetches the latest closed Snapshot proposal, matches votes to Events tab entries, calculates allocations, and writes vote%, USDC, and WETH amounts back to the Events tab (columns I–K).

```bash
npm run calculate

# Target a specific month
npm run calculate -- --month "Jan 2026"
```

**Idempotent:** warns and asks for confirmation before overwriting existing calculations.

---

### Phase 5 — Disburse

Reads calculated allocations from the Events tab and proposes a Safe batch transfer transaction.

```bash
npm run disburse

# Preview without proposing a transaction
npm run disburse -- --dry-run
```

**Idempotent:** aborts if `tx submitted` is already recorded in the Snapshot Summary tab for the current month.

---

## Matching Logic

Phase 4 matches Snapshot choice names to event names (Events tab column E) by:

1. Exact match (case-insensitive, normalized whitespace)
2. Partial match (choice contains event name or vice versa)

Unmatched choices or events are logged as warnings.

## Development

```bash
# Type-check without building
npx tsc --noEmit

# Build TypeScript
npm run build
```
