import { google, sheets_v4 } from 'googleapis';
import { config } from '../config.js';
import type { PoolAmounts, DisbursementResult, Allocation } from '../types/index.js';

let sheetsClient: sheets_v4.Sheets | null = null;

async function getClient(): Promise<sheets_v4.Sheets> {
  if (sheetsClient) {
    return sheetsClient;
  }

  const auth = new google.auth.JWT({
    email: config.google.serviceAccountEmail,
    key: config.google.privateKey,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

// Parse month/year from Snapshot proposal title
// e.g., "January 2026 Black Flag Disbursement" -> "Jan 2026"
export function extractMonthYear(proposalTitle: string): string {
  const months: Record<string, string> = {
    'january': 'Jan', 'february': 'Feb', 'march': 'Mar', 'april': 'Apr',
    'may': 'May', 'june': 'Jun', 'july': 'Jul', 'august': 'Aug',
    'september': 'Sep', 'october': 'Oct', 'november': 'Nov', 'december': 'Dec'
  };

  const titleLower = proposalTitle.toLowerCase();

  for (const [full, short] of Object.entries(months)) {
    if (titleLower.includes(full)) {
      // Find the year (4 digits)
      const yearMatch = proposalTitle.match(/\b(20\d{2})\b/);
      if (yearMatch) {
        return `${short} ${yearMatch[1]}`;
      }
    }
  }

  throw new Error(`Could not extract month/year from proposal title: "${proposalTitle}"`);
}

export async function readPoolAmounts(monthYear: string, sheetName: string = 'Snapshot Summary'): Promise<PoolAmounts> {
  const client = await getClient();

  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!C:E`,
  });

  const rows = response.data.values || [];

  // Find the row where column C matches the month/year
  for (const row of rows) {
    const cellMonthYear = String(row[0] || '').trim();

    if (cellMonthYear.toLowerCase() === monthYear.toLowerCase()) {
      const usdc = parseFloat(String(row[1] || '0')) || 0;
      const weth = parseFloat(String(row[2] || '0')) || 0;

      if (usdc === 0 && weth === 0) {
        throw new Error(`Pool amounts are zero for "${monthYear}" in sheet "${sheetName}"`);
      }

      return { usdc, weth };
    }
  }

  throw new Error(`No pool amounts found for "${monthYear}" in sheet "${sheetName}" column C`);
}

export async function updateSnapshotSummaryStatus(
  monthYear: string,
  status: string = 'tx submitted',
  sheetName: string = 'Snapshot Summary'
): Promise<void> {
  const client = await getClient();

  // Read column C to find the row matching monthYear
  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!C:C`,
  });

  const rows = response.data.values || [];
  let rowIndex = -1;

  for (let i = 0; i < rows.length; i++) {
    const cellValue = String(rows[i][0] || '').trim();
    if (cellValue.toLowerCase() === monthYear.toLowerCase()) {
      rowIndex = i + 1; // Sheets are 1-indexed
      break;
    }
  }

  if (rowIndex === -1) {
    throw new Error(`Could not find row for "${monthYear}" in ${sheetName} column C`);
  }

  // Update column B of that row to the status
  await client.spreadsheets.values.update({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!B${rowIndex}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[status]] },
  });

  console.log(`Updated ${sheetName} row ${rowIndex} column B to "${status}"`);
}

export async function writeVoteReconcile(
  allocations: Allocation[],
  monthYear: string,
  poolAmounts: PoolAmounts,
  sheetName: string = 'Vote Reconcile'
): Promise<void> {
  const client = await getClient();

  // Calculate totals
  const totalUsdc = allocations.reduce((sum, a) => sum + a.usdcAmount, 0);
  const totalWeth = allocations.reduce((sum, a) => sum + a.wethAmount, 0);

  // Build rows without the totals row first
  const dataRows: (string | number)[][] = [];

  // Header row: Month Year, blank, blank, total USDC, total WETH
  dataRows.push([monthYear, '', '', totalUsdc.toFixed(2), totalWeth.toFixed(6)]);

  // Individual allocation rows (indented)
  for (const a of allocations) {
    dataRows.push(['', a.recipient, `${a.votePercentage.toFixed(2)}%`, a.usdcAmount.toFixed(2), a.wethAmount.toFixed(6)]);
  }

  // Append the header and data rows first
  const appendResponse = await client.spreadsheets.values.append({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!A:E`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: dataRows },
  });

  // Parse the updated range to find where data was inserted
  // Format is like "Sheet!A10:E15"
  const updatedRange = appendResponse.data.updates?.updatedRange || '';
  const rangeMatch = updatedRange.match(/!A(\d+):/);

  if (rangeMatch) {
    const startRow = parseInt(rangeMatch[1], 10);
    const dataStartRow = startRow + 1; // First allocation row (after header)
    const dataEndRow = startRow + allocations.length; // Last allocation row
    const totalsRowNum = dataEndRow + 1;

    // Now append the totals row with SUM formulas
    const totalsRow = [['', '', '100.00%', `=SUM(D${dataStartRow}:D${dataEndRow})`, `=SUM(E${dataStartRow}:E${dataEndRow})`]];

    await client.spreadsheets.values.append({
      spreadsheetId: config.google.spreadsheetId,
      range: `${sheetName}!A:E`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: totalsRow },
    });

    // Add empty row for spacing
    await client.spreadsheets.values.append({
      spreadsheetId: config.google.spreadsheetId,
      range: `${sheetName}!A:E`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [['']] },
    });
  } else {
    // Fallback: append totals with hardcoded values if we can't parse the range
    const totalsRow = [['', '', '100.00%', totalUsdc.toFixed(2), totalWeth.toFixed(6)], ['']];

    await client.spreadsheets.values.append({
      spreadsheetId: config.google.spreadsheetId,
      range: `${sheetName}!A:E`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: totalsRow },
    });
  }
}

export async function writeAccounting(
  allocations: Allocation[],
  sheetName: string = 'Accounting'
): Promise<void> {
  const client = await getClient();

  // Format date as "Jan 27, 2026"
  const now = new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const today = `${months[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`;

  // Append new rows (never delete existing data)
  // Create two rows per recipient (one for USDC, one for WETH)
  // Columns: A=date, B/C=empty, D=Pending, E=amount, F=token, G=host name, H=address
  const rows: (string | number)[][] = [];
  for (const a of allocations) {
    if (a.usdcAmount > 0) {
      rows.push([today, '', '', 'Pending', a.usdcAmount, 'USDC', a.recipientName, a.address]);
    }
    if (a.wethAmount > 0) {
      rows.push([today, '', '', 'Pending', a.wethAmount, 'WETH', a.recipientName, a.address]);
    }
  }

  await client.spreadsheets.values.append({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!A:H`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
}

export async function readAllocationsFromSheet(
  sheetName: string = 'Accounting'
): Promise<Allocation[]> {
  const client = await getClient();

  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!A:D`,
  });

  const rows = response.data.values || [];
  if (rows.length < 2) {
    throw new Error(`No allocation data found in sheet "${sheetName}"`);
  }

  // Skip header row
  const dataRows = rows.slice(1);

  // Group by recipient address
  const allocationMap = new Map<string, Partial<Allocation>>();

  for (const row of dataRows) {
    const [recipient, token, amount, address] = row;
    const addr = String(address).toLowerCase();

    if (!allocationMap.has(addr)) {
      allocationMap.set(addr, {
        recipient: String(recipient),
        recipientName: String(recipient),
        address: addr,
        usdcAmount: 0,
        wethAmount: 0,
      });
    }

    const allocation = allocationMap.get(addr)!;

    if (String(token).toUpperCase() === 'USDC') {
      allocation.usdcAmount = parseFloat(String(amount)) || 0;
    } else if (String(token).toUpperCase() === 'WETH') {
      allocation.wethAmount = parseFloat(String(amount)) || 0;
    }
  }

  return Array.from(allocationMap.values()).map(a => ({
    recipient: a.recipient!,
    recipientName: a.recipientName || a.recipient!,
    address: a.address!,
    votes: 0,
    votePercentage: 0,
    usdcAmount: a.usdcAmount!,
    wethAmount: a.wethAmount!,
  }));
}

export async function writeAllSheets(result: DisbursementResult, monthYear: string): Promise<void> {
  await writeVoteReconcile(result.allocations, monthYear, result.poolAmounts);
  await writeAccounting(result.allocations);

  console.log('Successfully appended data to Google Sheets');
}
