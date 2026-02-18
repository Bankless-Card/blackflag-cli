import Safe from '@safe-global/protocol-kit';
import SafeApiKit from '@safe-global/api-kit';
import * as SignClientModule from '@walletconnect/sign-client';
import qrcode from 'qrcode-terminal';
import { createPublicClient, http, encodeFunctionData, parseUnits } from 'viem';

// Handle various module export formats
const SignClient = (SignClientModule as any).SignClient || (SignClientModule as any).default || SignClientModule;
import { base } from 'viem/chains';
import { config } from '../config.js';
import type { Allocation, SafeTransactionResult } from '../types/index.js';

const ERC20_ABI = [
  {
    name: 'transfer',
    type: 'function',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

export interface SafeTransactionData {
  to: string;
  value: string;
  data: string;
  operation?: number;
}

type SafeInstance = any;
type SafeApiKitInstance = any;

interface WalletConnectSession {
  signClient: any;
  topic: string;
  signerAddress: string;
}

let walletConnectSession: WalletConnectSession | null = null;

async function initializeWalletConnect(): Promise<WalletConnectSession> {
  console.log('\nInitializing WalletConnect...');

  const signClient = await SignClient.init({
    projectId: config.walletConnect.projectId,
    metadata: {
      name: 'Blackflag Disbursement CLI',
      description: 'Monthly disbursement tool for Blackflag DAO',
      url: 'https://blackflag.eth',
      icons: ['https://avatars.githubusercontent.com/u/37784886'],
    },
  });

  // Create connection URI
  const { uri, approval } = await signClient.connect({
    requiredNamespaces: {
      eip155: {
        methods: ['personal_sign', 'eth_signTypedData_v4'],
        chains: ['eip155:8453'], // Base
        events: ['accountsChanged', 'chainChanged'],
      },
    },
  });

  if (!uri) {
    throw new Error('Failed to generate WalletConnect URI');
  }

  console.log('\n========================================');
  console.log('WALLETCONNECT: Connect with Rainbow or any WalletConnect wallet');
  console.log('========================================\n');

  // Display QR code for mobile wallets
  console.log('Scan this QR code with your wallet app:\n');
  qrcode.generate(uri, { small: true });

  console.log('\nOr copy this URI:');
  console.log(uri);
  console.log('\n========================================');
  console.log('Waiting for wallet connection...');
  console.log('========================================\n');

  // Wait for the wallet to approve the session
  const session = await approval();

  // Extract the connected account
  const accounts = session.namespaces.eip155?.accounts || [];
  if (accounts.length === 0) {
    throw new Error('No accounts found in WalletConnect session');
  }

  // Account format is "eip155:chainId:address"
  const signerAddress = accounts[0].split(':')[2];

  console.log(`\nWallet connected successfully!`);
  console.log(`Signer address: ${signerAddress}`);

  walletConnectSession = {
    signClient,
    topic: session.topic,
    signerAddress,
  };

  return walletConnectSession;
}

async function requestSignature(safeTxHash: string, signerAddress: string): Promise<string> {
  if (!walletConnectSession) {
    throw new Error('WalletConnect session not initialized');
  }

  const { signClient, topic } = walletConnectSession;

  console.log('\n========================================');
  console.log('SIGNATURE REQUEST');
  console.log('========================================');
  console.log('Please check your wallet and approve the signature request.');
  console.log(`\nSafe Transaction Hash: ${safeTxHash}`);
  console.log('========================================\n');

  // Request signature using personal_sign
  // For Safe transactions, we sign the safeTxHash using personal_sign
  const signature: string = await signClient.request({
    topic,
    chainId: 'eip155:8453',
    request: {
      method: 'personal_sign',
      params: [safeTxHash, signerAddress],
    },
  });

  console.log('Signature received!');

  return signature;
}

async function cleanupWalletConnect(): Promise<void> {
  if (walletConnectSession) {
    try {
      await walletConnectSession.signClient.disconnect({
        topic: walletConnectSession.topic,
        reason: {
          code: 6000,
          message: 'Session ended by application',
        },
      });
    } catch (error) {
      // Ignore cleanup errors
    }
    walletConnectSession = null;
  }
}

export async function initializeSafe(): Promise<{ protocolKit: SafeInstance; apiKit: SafeApiKitInstance }> {
  // Initialize Safe without a signer - we'll use WalletConnect for signing
  // Handle different module export formats
  const SafeFactory = (Safe as any).default || Safe;
  const ApiKitFactory = (SafeApiKit as any).default || SafeApiKit;

  const protocolKit = await SafeFactory.init({
    provider: config.chain.rpcUrl,
    safeAddress: config.safe.address,
  });

  // SafeApiKit configuration - use API key if provided, otherwise use txServiceUrl
  const apiKitConfig: any = {
    chainId: BigInt(config.chain.id),
  };

  if (config.safe.apiKey) {
    apiKitConfig.apiKey = config.safe.apiKey;
  } else {
    // Use the default Safe Transaction Service URL for Base
    apiKitConfig.txServiceUrl = 'https://safe-transaction-base.safe.global';
  }

  const apiKit = new ApiKitFactory(apiKitConfig);

  return { protocolKit, apiKit };
}

function buildTransferData(
  tokenAddress: string,
  recipientAddress: string,
  amount: bigint
): SafeTransactionData {
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: 'transfer',
    args: [recipientAddress as `0x${string}`, amount],
  });

  return {
    to: tokenAddress,
    value: '0',
    data,
    operation: 0, // Call
  };
}

export function buildBatchTransactions(allocations: Allocation[]): SafeTransactionData[] {
  const transactions: SafeTransactionData[] = [];

  for (const allocation of allocations) {
    // USDC has 6 decimals
    if (allocation.usdcAmount > 0) {
      const usdcAmountWei = parseUnits(allocation.usdcAmount.toFixed(6), 6);
      transactions.push(
        buildTransferData(config.tokens.usdc, allocation.address, usdcAmountWei)
      );
    }

    // WETH has 18 decimals
    if (allocation.wethAmount > 0) {
      const wethAmountWei = parseUnits(allocation.wethAmount.toFixed(18), 18);
      transactions.push(
        buildTransferData(config.tokens.weth, allocation.address, wethAmountWei)
      );
    }
  }

  return transactions;
}

// Adjust signature for Safe's expected format
// Safe expects signature in format: {32-bytes r}{32-bytes s}{1-byte v}
// personal_sign returns: 0x + r (64 chars) + s (64 chars) + v (2 chars)
// We need to adjust v: if v is 0 or 1, add 27 to get 27 or 28
// Then add 4 to indicate it's an eth_sign signature type for Safe
function adjustSignatureForSafe(signature: string): string {
  // Remove 0x prefix if present
  const sig = signature.startsWith('0x') ? signature.slice(2) : signature;

  // Signature should be 65 bytes (130 hex chars)
  if (sig.length !== 130) {
    throw new Error(`Invalid signature length: expected 130 hex chars, got ${sig.length}`);
  }

  const r = sig.slice(0, 64);
  const s = sig.slice(64, 128);
  let v = parseInt(sig.slice(128, 130), 16);

  // Normalize v value
  if (v < 27) {
    v += 27;
  }

  // Add 4 to indicate eth_sign signature type for Safe
  // This tells Safe the message was prefixed with "\x19Ethereum Signed Message:\n32"
  v += 4;

  return '0x' + r + s + v.toString(16).padStart(2, '0');
}

export async function proposeSafeTransactions(
  transactions: SafeTransactionData[]
): Promise<SafeTransactionResult> {
  if (transactions.length === 0) {
    throw new Error('No transactions to propose');
  }

  const { protocolKit, apiKit } = await initializeSafe();

  console.log(`Building Safe transaction with ${transactions.length} transfers...`);

  // Create the Safe transaction
  const safeTransaction = await protocolKit.createTransaction({
    transactions,
  });

  // Get the transaction hash
  const safeTxHash = await protocolKit.getTransactionHash(safeTransaction);

  // Initialize WalletConnect and get user to connect their wallet
  const wcSession = await initializeWalletConnect();
  const signerAddress = wcSession.signerAddress;

  // Verify the signer is an owner of the Safe
  const owners = await protocolKit.getOwners();
  const isOwner = owners.some(
    (owner: string) => owner.toLowerCase() === signerAddress.toLowerCase()
  );

  if (!isOwner) {
    await cleanupWalletConnect();
    throw new Error(
      `Connected wallet (${signerAddress}) is not an owner of the Safe. ` +
      `Safe owners: ${owners.join(', ')}`
    );
  }

  console.log(`\nSigning transaction with Safe owner: ${signerAddress}`);

  try {
    // Request signature via WalletConnect
    const rawSignature = await requestSignature(safeTxHash, signerAddress);

    // Adjust signature format for Safe
    const adjustedSignature = adjustSignatureForSafe(rawSignature);

    console.log('\nProposing transaction to Safe...');
    console.log(`Safe address: ${config.safe.address}`);
    console.log(`Sender address: ${signerAddress}`);
    console.log(`Safe TX Hash: ${safeTxHash}`);
    console.log(`Signature: ${adjustedSignature}`);
    console.log(`Transaction data:`, JSON.stringify(safeTransaction.data, null, 2));

    // Try direct API call to see actual error
    const txServiceUrl = 'https://safe-transaction-base.safe.global';
    const proposalBody = {
      to: safeTransaction.data.to,
      value: safeTransaction.data.value,
      data: safeTransaction.data.data,
      operation: safeTransaction.data.operation,
      baseGas: safeTransaction.data.baseGas,
      gasPrice: safeTransaction.data.gasPrice,
      gasToken: safeTransaction.data.gasToken,
      refundReceiver: safeTransaction.data.refundReceiver,
      nonce: safeTransaction.data.nonce,
      safeTxGas: safeTransaction.data.safeTxGas,
      contractTransactionHash: safeTxHash,
      sender: signerAddress,
      signature: adjustedSignature,
      origin: 'Blackflag Disbursement CLI',
    };

    console.log('Making direct API call...');
    const response = await fetch(
      `${txServiceUrl}/api/v1/safes/${config.safe.address}/multisig-transactions/`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(proposalBody),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`API Error ${response.status}: ${errorText}`);
      throw new Error(`Safe API error: ${response.status} - ${errorText}`);
    }

    console.log('Transaction proposed via direct API call!');

    console.log(`\nTransaction proposed successfully!`);
    console.log(`Safe TX Hash: ${safeTxHash}`);
    console.log(`View in Safe UI: https://app.safe.global/transactions/queue?safe=base:${config.safe.address}`);

    return {
      safeTxHash,
      safeAddress: config.safe.address,
      transactionCount: transactions.length,
    };
  } finally {
    await cleanupWalletConnect();
  }
}

export async function proposeTransaction(
  allocations: Allocation[]
): Promise<SafeTransactionResult> {
  const transactions = buildBatchTransactions(allocations);
  return proposeSafeTransactions(transactions);
}

export async function getSafeInfo(): Promise<{
  address: string;
  threshold: number;
  owners: string[];
  nonce: number;
}> {
  const { protocolKit } = await initializeSafe();

  const [threshold, owners, nonce] = await Promise.all([
    protocolKit.getThreshold(),
    protocolKit.getOwners(),
    protocolKit.getNonce(),
  ]);

  return {
    address: config.safe.address,
    threshold,
    owners,
    nonce,
  };
}

export async function getTokenBalances(): Promise<{ usdc: string; weth: string }> {
  const publicClient = createPublicClient({
    chain: base,
    transport: http(config.chain.rpcUrl),
  });

  const balanceOfAbi = [
    {
      name: 'balanceOf',
      type: 'function',
      inputs: [{ name: 'account', type: 'address' }],
      outputs: [{ name: '', type: 'uint256' }],
    },
  ] as const;

  const [usdcBalance, wethBalance] = await Promise.all([
    publicClient.readContract({
      address: config.tokens.usdc as `0x${string}`,
      abi: balanceOfAbi,
      functionName: 'balanceOf',
      args: [config.safe.address as `0x${string}`],
    }),
    publicClient.readContract({
      address: config.tokens.weth as `0x${string}`,
      abi: balanceOfAbi,
      functionName: 'balanceOf',
      args: [config.safe.address as `0x${string}`],
    }),
  ]);

  // USDC has 6 decimals, WETH has 18
  return {
    usdc: (Number(usdcBalance) / 1e6).toFixed(2),
    weth: (Number(wethBalance) / 1e18).toFixed(6),
  };
}
