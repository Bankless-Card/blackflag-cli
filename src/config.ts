import dotenv from 'dotenv';

dotenv.config();

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function optionalEnv(key: string, defaultValue: string): string {
  return process.env[key] || defaultValue;
}

export const config = {
  // Google Sheets
  google: {
    serviceAccountEmail: requireEnv('GOOGLE_SERVICE_ACCOUNT_EMAIL'),
    privateKey: requireEnv('GOOGLE_PRIVATE_KEY').replace(/\\n/g, '\n'),
    spreadsheetId: requireEnv('SPREADSHEET_ID'),
  },

  // Tally.so
  tally: {
    apiKey: requireEnv('TALLY_API_KEY'),
    formId: requireEnv('TALLY_FORM_ID'),
  },

  // Safe
  safe: {
    address: requireEnv('SAFE_ADDRESS'),
    apiKey: optionalEnv('SAFE_API_KEY', ''),
  },

  // WalletConnect
  walletConnect: {
    projectId: requireEnv('WALLETCONNECT_PROJECT_ID'),
  },

  // Token Addresses (Base)
  tokens: {
    usdc: optionalEnv('USDC_ADDRESS', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    weth: optionalEnv('WETH_ADDRESS', '0x4200000000000000000000000000000000000006'),
  },

  // Snapshot
  snapshot: {
    space: optionalEnv('SNAPSHOT_SPACE', 'black-flag.eth'),
    graphqlUrl: 'https://hub.snapshot.org/graphql',
  },

  // Base Network
  chain: {
    id: 8453,
    rpcUrl: optionalEnv('BASE_RPC_URL', 'https://mainnet.base.org'),
  },
};

export function validateConfig(): void {
  // Validate addresses are valid hex
  const addressFields = [config.safe.address, config.tokens.usdc, config.tokens.weth];
  for (const addr of addressFields) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
      throw new Error(`Invalid address format: ${addr}`);
    }
  }

  // Validate WalletConnect project ID
  if (!config.walletConnect.projectId || config.walletConnect.projectId.length < 10) {
    throw new Error('Invalid WalletConnect project ID');
  }
}

export type Config = typeof config;
