# Black Flag Monthly Disbursement Automation

Automate the monthly workflow of processing Snapshot votes, updating Google Sheets, and proposing Safe multisig transactions for USDC and WETH disbursements to event hosts on Base.

## Architecture

```
┌─────────────────┐     ┌─────────────────┐
│  Snapshot API   │     │   Tally.so API  │
│  (GraphQL)      │     │  (form data)    │
└────────┬────────┘     └────────┬────────┘
         │                       │
         └───────────┬───────────┘
                     ▼
         ┌──────────────────────┐     ┌─────────────────┐
         │  Disbursement        │────▶│  Google Sheets  │
         │  Calculator          │     │  API            │
         └──────────┬───────────┘     └─────────────────┘
                    │
                    ▼
           ┌─────────────────┐
           │  Safe TX API    │
           │  (Base)         │
           └─────────────────┘
```

## Setup

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment

Copy the example environment file and fill in your credentials:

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

#### Safe Signer Key

- Export a private key for one of the Safe signers
- This will be used to propose (not execute) transactions
- Other signers will approve via Safe UI

### 4. Google Sheets Setup

Your spreadsheet should have:

- **Pool** tab: Contains USDC and WETH pool amounts to distribute
  - Column A: Label (e.g., "USDC", "WETH")
  - Column B: Amount

The script will create/update these tabs:
- **Snapshot Summary**: Proposal details and totals
- **Vote Reconcile**: Vote breakdown per recipient
- **Accounting**: Transfer records (2 rows per recipient)

## Usage

### CLI Commands

```bash
# Preview allocations without making any changes
npm run preview

# Full workflow: fetch data → calculate → update sheets → propose Safe tx
npm run disburse

# Only update Google Sheets (skip Safe proposal)
npm run sheets-only

# Only propose Safe transaction (read from existing sheet)
npm run safe-only

# Check status of all services
npx tsx src/index.ts status
```

### HTTP API (Optional)

Start the server:

```bash
npm run server
```

Endpoints:

- `GET /status` - Health check and Safe status
- `GET /preview` - Preview current disbursement calculation
- `POST /disburse` - Execute disbursement workflow
  - Body options: `{ dryRun: boolean, skipSheets: boolean, skipSafe: boolean }`

## Data Flow

1. **Tally.so** → Recipient names + wallet addresses (from form submissions)
2. **Snapshot** → Vote results per recipient/choice
3. **Google Sheets** → Read pool amounts (USDC/WETH totals), write results
4. **Calculator** → Match recipients, calculate allocations
5. **Safe** → Propose batch transfer transactions

## Matching Logic

The calculator matches Snapshot choice names to Tally form recipients by:

1. Exact match (case-insensitive)
2. Partial match (choice contains recipient name or vice versa)

Unmatched choices or recipients are logged as warnings.

## Development

```bash
# Run in development mode
npm run dev preview

# Build TypeScript
npm run build

# Run compiled JS
npm start
```

## Verification

1. **Preview command**: Run `npm run preview` to verify:
   - Snapshot data extraction works
   - Tally form data is fetched
   - Recipients match between systems
   - Allocations calculate correctly

2. **Sheets test**: Run `npm run sheets-only`, verify spreadsheet tabs update correctly

3. **Safe test**: Run `npm run safe-only`, verify transaction appears in Safe UI

4. **End-to-end**: Run `npm run disburse` for full workflow
