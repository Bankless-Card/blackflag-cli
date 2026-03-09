import { google, sheets_v4 } from 'googleapis';
import { config } from '../config.js';
import type { PoolAmounts, DisbursementResult, Allocation, EventRecord } from '../types/index.js';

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

// ── Snapshot Summary helpers ─────────────────────────────────────────────────

// Return the status string from column B for the given monthYear row (col C).
// Returns '' if the row does not exist yet.
export async function readSnapshotSummaryStatus(
  monthYear: string,
  sheetName = 'Snapshot Summary'
): Promise<string> {
  const client = await getClient();

  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!B:C`,
  });

  for (const row of response.data.values || []) {
    const cellMonthYear = String(row[1] || '').trim();
    if (cellMonthYear.toLowerCase() === monthYear.toLowerCase()) {
      return String(row[0] || '').trim();
    }
  }

  return '';
}

// Write (or overwrite) the yield row for a given monthYear in Snapshot Summary.
// Columns written: B=status, C=monthYear, D=usdc, E=weth.
export async function writeYieldToSnapshotSummary(
  monthYear: string,
  usdc: string,
  weth: string,
  status: string,
  sheetName = 'Snapshot Summary'
): Promise<void> {
  const client = await getClient();

  // Find existing row by scanning column C
  const lookup = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!C:C`,
  });

  const rows = lookup.data.values || [];
  let rowIndex = -1;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim().toLowerCase() === monthYear.toLowerCase()) {
      rowIndex = i + 1;
      break;
    }
  }

  if (rowIndex !== -1) {
    // Update existing row — B=status, C=monthYear, D=usdc, E=weth
    await client.spreadsheets.values.update({
      spreadsheetId: config.google.spreadsheetId,
      range: `${sheetName}!B${rowIndex}:E${rowIndex}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [[status, monthYear, usdc, weth]] },
    });
    console.log(`Updated Snapshot Summary row ${rowIndex} for ${monthYear} (status: "${status}")`);
  } else {
    // Append a new row: A='', B=status, C=monthYear, D=usdc, E=weth
    await client.spreadsheets.values.append({
      spreadsheetId: config.google.spreadsheetId,
      range: `${sheetName}!A:E`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [['', status, monthYear, usdc, weth]] },
    });
    console.log(`Appended Snapshot Summary row for ${monthYear} (status: "${status}")`);
  }
}

// ── Events tab helpers ───────────────────────────────────────────────────────

// Return all submission IDs already present in column G of the Events tab.
export async function readEventSubmissionIds(
  sheetName = 'Events'
): Promise<Set<string>> {
  const client = await getClient();

  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!G:G`,
  });

  const ids = new Set<string>();
  for (const row of response.data.values || []) {
    const id = String(row[0] || '').trim();
    if (id) ids.add(id);
  }
  return ids;
}

// Append one row per EventRecord to the Events tab (columns A–H).
export async function writeEventsToSheet(
  events: EventRecord[],
  sheetName = 'Events'
): Promise<void> {
  if (events.length === 0) return;

  const client = await getClient();

  const rows = events.map(e => [
    e.month,
    e.attendees,
    e.host,
    e.location,
    e.eventName,
    e.walletAddress,
    e.submissionId,
    e.status,
  ]);

  await client.spreadsheets.values.append({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!A:H`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
}

// Read all EventRecords for a given monthYear from the Events tab.
// Skips rows where column H = "disqualified".
// Sets rowIndex to the 1-based sheet row number for each record.
export async function readEventsFromSheet(
  monthYear: string,
  sheetName = 'Events'
): Promise<EventRecord[]> {
  const client = await getClient();

  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!A:K`,
  });

  const results: EventRecord[] = [];
  const rows = response.data.values || [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowMonth = String(row[0] || '').trim();
    const status = String(row[7] || '').trim();

    if (rowMonth.toLowerCase() !== monthYear.toLowerCase()) continue;
    if (status.toLowerCase() === 'disqualified') continue;

    const votePercentRaw = String(row[8] || '').replace('%', '').trim();
    const usdcRaw = String(row[9] || '').trim();
    const wethRaw = String(row[10] || '').trim();

    results.push({
      month: rowMonth,
      attendees: parseFloat(String(row[1] || '0')) || 0,
      host: String(row[2] || '').trim(),
      location: String(row[3] || '').trim(),
      eventName: String(row[4] || '').trim(),
      walletAddress: String(row[5] || '').trim(),
      submissionId: String(row[6] || '').trim(),
      status,
      votePercent: votePercentRaw ? (parseFloat(votePercentRaw) || undefined) : undefined,
      usdcAmount: usdcRaw ? (parseFloat(usdcRaw) || undefined) : undefined,
      wethAmount: wethRaw ? (parseFloat(wethRaw) || undefined) : undefined,
      rowIndex: i + 1,
    });
  }

  return results;
}

// Update columns I (vote%), J (USDC), K (WETH) for a specific sheet row.
export async function updateEventCalculations(
  rowIndex: number,
  votePercent: number,
  usdc: number,
  weth: number,
  sheetName = 'Events'
): Promise<void> {
  const client = await getClient();

  await client.spreadsheets.values.update({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!I${rowIndex}:K${rowIndex}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [[`${votePercent.toFixed(2)}%`, usdc.toFixed(2), weth.toFixed(6)]],
    },
  });
}

// Build Allocation[] from the Events tab for the given monthYear.
// Reads columns A–K; skips disqualified rows and rows with no USDC or WETH amount.
export async function readCalculatedAllocations(
  monthYear: string,
  sheetName = 'Events'
): Promise<Allocation[]> {
  const client = await getClient();

  const response = await client.spreadsheets.values.get({
    spreadsheetId: config.google.spreadsheetId,
    range: `${sheetName}!A:K`,
  });

  const allocations: Allocation[] = [];

  for (const row of response.data.values || []) {
    const rowMonth = String(row[0] || '').trim();
    const status = String(row[7] || '').trim().toLowerCase();

    if (rowMonth.toLowerCase() !== monthYear.toLowerCase()) continue;
    if (status === 'disqualified') continue;

    const usdc = parseFloat(String(row[9] || '0')) || 0;
    const weth = parseFloat(String(row[10] || '0')) || 0;
    if (usdc === 0 && weth === 0) continue;

    const votePercent = parseFloat(String(row[8] || '0').replace('%', '')) || 0;

    allocations.push({
      recipient: String(row[4] || '').trim(),      // Col E: event name
      recipientName: String(row[2] || '').trim(),  // Col C: host
      address: String(row[5] || '').trim(),        // Col F: wallet
      votes: 0,
      votePercentage: votePercent,
      usdcAmount: usdc,
      wethAmount: weth,
    });
  }

  return allocations;
}
