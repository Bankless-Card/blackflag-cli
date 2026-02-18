import { createPublicClient, http, encodeFunctionData, formatUnits } from 'viem';
import { base } from 'viem/chains';
import { config } from '../config.js';
import type { SafeTransactionData } from './safe.js';

// PoolTogether-style vault configs
const VAULT_CONFIGS = [
  {
    address: '0x23Cd31beEc8980E7F8AEb7E76D45Fe3da4de1592' as `0x${string}`,
    depositToken: config.tokens.weth as `0x${string}`,
    decimals: 18,
    symbol: 'WETH',
  },
  {
    address: '0x119D2bc7bB9b94F5518Ce30169457FF358B47535' as `0x${string}`,
    depositToken: config.tokens.usdc as `0x${string}`,
    decimals: 6,
    symbol: 'USDC',
  },
] as const;

const VAULT_ABI = [
  {
    name: 'liquidatableBalanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: '_tokenOut', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    name: 'transferTokensOut',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: '', type: 'address' },
      { name: '_receiver', type: 'address' },
      { name: '_tokenOut', type: 'address' },
      { name: '_amountOut', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bytes' }],
  },
] as const;

export interface VaultYieldInfo {
  vaultAddress: string;
  symbol: string;
  decimals: number;
  depositToken: string;
  availableYield: bigint;
  yieldToWithdraw: bigint;
  daysInLastMonth: number;
  currentDayOfMonth: number;
}

function getDaysInLastMonth(): number {
  const now = new Date();
  // Last month: go back to first of current month, then back one day to get last month
  const firstOfCurrentMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastDayOfPrevMonth = new Date(firstOfCurrentMonth.getTime() - 1);
  return lastDayOfPrevMonth.getDate();
}

export async function getVaultYieldInfo(): Promise<VaultYieldInfo[]> {
  const publicClient = createPublicClient({
    chain: base,
    transport: http(config.chain.rpcUrl),
  });

  const daysInLastMonth = getDaysInLastMonth();
  const currentDayOfMonth = new Date().getDate();
  const results: VaultYieldInfo[] = [];

  for (const vault of VAULT_CONFIGS) {
    const availableYield = await publicClient.readContract({
      address: vault.address,
      abi: VAULT_ABI,
      functionName: 'liquidatableBalanceOf',
      args: [vault.depositToken],
    });

    const yieldToWithdraw = (availableYield * BigInt(daysInLastMonth)) / BigInt(daysInLastMonth + currentDayOfMonth);

    results.push({
      vaultAddress: vault.address,
      symbol: vault.symbol,
      decimals: vault.decimals,
      depositToken: vault.depositToken,
      availableYield,
      yieldToWithdraw,
      daysInLastMonth,
      currentDayOfMonth,
    });
  }

  return results;
}

export function buildWithdrawTransactions(vaults: VaultYieldInfo[]): SafeTransactionData[] {
  const transactions: SafeTransactionData[] = [];
  const safeAddress = config.safe.address as `0x${string}`;

  for (const vault of vaults) {
    if (vault.yieldToWithdraw === 0n) {
      continue;
    }

    const data = encodeFunctionData({
      abi: VAULT_ABI,
      functionName: 'transferTokensOut',
      args: [
        safeAddress,
        safeAddress,
        vault.depositToken as `0x${string}`,
        vault.yieldToWithdraw,
      ],
    });

    transactions.push({
      to: vault.vaultAddress,
      value: '0',
      data,
      operation: 0,
    });
  }

  return transactions;
}

export function formatYieldSummary(vaults: VaultYieldInfo[]): string {
  const lines: string[] = ['=== Vault Yield Summary ===', ''];

  for (const vault of vaults) {
    const available = formatUnits(vault.availableYield, vault.decimals);
    const toWithdraw = formatUnits(vault.yieldToWithdraw, vault.decimals);

    lines.push(`${vault.symbol} Vault (${vault.vaultAddress}):`);
    lines.push(`  Available yield:      ${available} ${vault.symbol}`);
    lines.push(`  Yield to withdraw:    ${toWithdraw} ${vault.symbol}`);
    lines.push(`  Days in last month:   ${vault.daysInLastMonth}`);
    lines.push(`  Current day of month: ${vault.currentDayOfMonth}`);
    lines.push('');
  }

  return lines.join('\n');
}
