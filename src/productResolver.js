'use strict';
/**
 * Product resolver for v0.2.2: match Carrefour lines by EAN/code ONLY (no fuzzy names),
 * auto-create missing products, fix duplicates with tie-breakers.
 * 
 * Root cause fix for: "SARATELE CHIMEN 400G" matching "SARATELE FENICUL CARBUNE 400G"
 * due to fuzzy name scoring. Now: EAN/Carrefour code exact match only.
 */

const norm = s => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]+/g, ' ').trim();

/**
 * GTIN normalization: strip non-digits, remove leading zeros, 8-14 digits.
 * Fixes: '0739113583031' != '739113583031' issue in v0.2.1 setup.
 */
function gtin(s) {
  const d = String(s ?? '').replace(/\D/g, '').replace(/^0+/, '');
  return (d.length >= 8 && d.length <= 14) ? d : null;
}

/**
 * Code normalization: any cell that looks like a code (digits>=6 or alnum SKU).
 */
function isCodeLike(val) {
  const s = String(val ?? '').trim();
  if (!s) return false;
  // Pure digits >= 6 characters (codes, EANs, Carrefour codes)
  if (/^\d{6,}$/.test(s)) return true;
  // Alphanumeric SKU patterns (e.g. "14534188", "F0123", "ABC-123")
  if (s.length >= 4 && /^[A-Za-z0-9]/.test(s) && /[0-9]/.test(s)) return true;
  return false;
}

/**
 * Unit vocabulary for detection (pieces vs weight/volume).
 */
const UNIT_VOCAB = {
  pieces: ['BUC', 'BUCATA', 'BUCATI', 'PCE', 'A', 'UNIT', 'UNITATE', 'PCS', 'PC', 'BK', 'XPP'],
  weight: ['KG', 'KILOGRAM', 'G', 'GRAM', 'GRAME', 'GRM'],
  volume: ['L', 'LITRU', 'LITRI', 'ML', 'MILILITRU'],
};

function normalizeUnit(val) {
  const s = norm(String(val ?? '').trim());
  if (!s) return null;
  for (const [cls, list] of Object.entries(UNIT_VOCAB)) {
    if (list.includes(s)) return cls;
  }
  return null;
}

/**
 * Detect column types by CONTENT, not header names.
 * SmartBill discovered-smartbill.json has shifted headers: Cod column missing, codes in Descriere.
 * 
 * Returns: { id, name, codes: [{col, raw, gtin}], unit, vat, price }
 */
function normalizeCatalog(rows, log = () => {}) {
  if (!rows || !rows.length) return [];
  
  const headers = Object.keys(rows[0]);
  const columnTypes = {}; // col -> type
  let loggedOnce = false;
  
  // Detect column types by sampling first 10 rows
  const sample = rows.slice(0, 10);
  for (const col of headers) {
    const values = sample.map(r => r[col]).filter(v => v != null && String(v).trim());
    if (!values.length) continue;
    
    // ID: numeric, usually "ID produs" or similar
    if (col.match(/id/i) && values.every(v => /^\d+$/.test(String(v)))) {
      if (!columnTypes.id) columnTypes.id = col;
    }
    
    // Name: "Denumire" or text column, often the longest text values
    if (col.match(/denumire|nume|name/i)) {
      if (!columnTypes.name) columnTypes.name = col;
    }
    
    // VAT: pattern like "11%" or "11 %"
    if (values.some(v => /^\d+\s*%/.test(String(v)))) {
      if (!columnTypes.vat) columnTypes.vat = col;
    }
    
    // Price: numeric, often in price/pret/valoare columns
    if (col.match(/pret|price|valoare|suma/i) && values.every(v => !isNaN(parseFloat(String(v).replace(',', '.'))))) {
      if (!columnTypes.price) columnTypes.price = col;
    }
    
    // Unit: matches unit vocabulary
    if (values.some(v => normalizeUnit(v))) {
      if (!columnTypes.unit) columnTypes.unit = col;
    }
  }
  
  // ID fallback: first numeric column
  if (!columnTypes.id) {
    for (const col of headers) {
      if (rows.slice(0, 5).every(r => r[col] != null && /^\d+$/.test(String(r[col])))) {
        columnTypes.id = col;
        break;
      }
    }
  }
  
  // Name fallback: Look for the column with longest average text length (likely product names)
  if (!columnTypes.name && headers.length > 1) {
    const avgLengths = headers.map(col => {
      const lens = sample.map(r => String(r[col] || '').length);
      const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
      return { col, avg };
    }).filter(x => x.avg > 10); // Names are typically longer than 10 chars
    
    if (avgLengths.length > 0) {
      avgLengths.sort((a, b) => b.avg - a.avg);
      columnTypes.name = avgLengths[0].col;
    } else {
      // Last resort: second column
      columnTypes.name = headers[1];
    }
  }
  
  if (!loggedOnce) {
    log(`[productResolver] Detected columns: ${JSON.stringify(columnTypes)}`);
    loggedOnce = true;
  }
  
  return rows.map((row, idx) => {
    const id = row[columnTypes.id] ? String(row[columnTypes.id]) : null;
    const name = row[columnTypes.name] ? String(row[columnTypes.name]).trim() : null;
    
    // Extract SKU from specific "Cod produs" / "Cod" column (may be empty if account doesn't use codes)
    const skuCol = headers.find(h => h.match(/^Cod(\s+produs)?$/i));
    const sku = skuCol && row[skuCol] ? String(row[skuCol]).trim() : null;
    
    // Extract codes from ALL columns that look like codes (for matching)
    // R4: ALWAYS tokenize (even code-like cells) to handle "EAN 739113583999 CF 14534999"
    // R4.7-5: skip id/colN columns (8-digit IDs shouldn't match as CF codes)
    const codes = [];
    for (const [col, val] of Object.entries(row)) {
      if (!val) continue;
      if (col === 'id' || /^col\d+$/i.test(col)) continue; // R4.7-5: exclude internal columns
      const raw = String(val).trim();
      
      // Try whole value first (for single-code cells)
      if (isCodeLike(raw)) {
        const g = gtin(raw);
        codes.push({ col, raw, gtin: g });
      }
      
      // R4.7-1: ALWAYS tokenize in addition to whole-value check
      const tokens = raw.split(/[^A-Za-z0-9]+/).filter(t => t.length >= 6 && t !== raw);
      for (const token of tokens) {
        const g = gtin(token);
        // Accept as code if: valid GTIN, or 8 digits (Carrefour code pattern)
        if (g || /^\d{8}$/.test(token)) {
          codes.push({ col, raw: token, gtin: g });
        }
      }
    }
    
    const unit = columnTypes.unit ? normalizeUnit(row[columnTypes.unit]) : null;
    const vatRaw = columnTypes.vat ? String(row[columnTypes.vat] ?? '') : '';
    const vat = parseFloat(vatRaw.replace(/[^\d.,]/g, '').replace(',', '.'));
    const price = columnTypes.price ? parseFloat(String(row[columnTypes.price] ?? '').replace(',', '.')) : null;
    
    return {
      id: id || `row${idx}`,
      name,
      sku, // Actual product code/SKU from "Cod produs" column (not ID, not any code cell)
      codes, // All code-like cells for matching
      unit,
      vat: Number.isFinite(vat) ? vat : null,
      price: Number.isFinite(price) ? price : null,
      _raw: row, // Keep for debugging
    };
  }).filter(p => p.name); // Skip rows without name
}

/**
 * Match a Carrefour order line to catalog products.
 * 
 * Matching order (stop at first step with candidates):
 * 0) Explicit pin smartbillId (only if codes don't contradict)
 * 1) EAN GTIN-normalized vs every code cell
 * 2) Carrefour code exact (trim, case-insens) vs every code cell
 * 3) NOTHING else - no fuzzy names
 * 
 * Returns: { match: 'pin'|'ean'|'carrefourCode'|'duplicate'|'missing', candidates: [...], chosen: {...} }
 *          or { match: 'conflict', candidates: [...], reason: '...' }
 */
function matchProduct(line, catalog, pins = {}, log = () => {}) {
  const { name, ean, carrefourCode, qty, price, vat, unitCode } = line;
  
  // Step 0: Explicit pin
  if (pins[ean]) {
    const pinId = String(pins[ean]);
    const pinned = catalog.find(p => String(p.id) === pinId);
    if (pinned) {
      // Check if pin contradicts line's EAN/code
      const lineGtin = gtin(ean);
      const pinHasLineEan = lineGtin && pinned.codes.some(c => c.gtin === lineGtin);
      const lineCode = carrefourCode ? String(carrefourCode).trim().toUpperCase() : null;
      const pinHasLineCode = lineCode && pinned.codes.some(c => c.raw.trim().toUpperCase() === lineCode);
      
      // If pin has codes but none match line, reject pin
      if (pinned.codes.length > 0 && lineGtin && !pinHasLineEan) {
        log(`[matchProduct] Pin ${pinId} rejected: EAN mismatch (line ${ean}, pin has ${pinned.codes.map(c => c.raw).join(', ')})`);
      } else if (pinned.codes.length > 0 && lineCode && !pinHasLineCode) {
        log(`[matchProduct] Pin ${pinId} rejected: code mismatch (line ${carrefourCode}, pin has ${pinned.codes.map(c => c.raw).join(', ')})`);
      } else {
        return { match: 'pin', candidates: [pinned], chosen: pinned };
      }
    }
  }
  
  let candidates = [];
  let matchType = null;
  
  // Step 1: EAN match
  const lineGtin = gtin(ean);
  if (lineGtin) {
    candidates = catalog.filter(p => p.codes.some(c => c.gtin === lineGtin));
    if (candidates.length > 0) {
      matchType = 'ean';
      log(`[matchProduct] EAN match: ${lineGtin} -> ${candidates.length} products`);
    }
  }
  
  // Step 2: Carrefour code match
  if (candidates.length === 0 && carrefourCode) {
    const lineCode = String(carrefourCode).trim().toUpperCase();
    candidates = catalog.filter(p => p.codes.some(c => c.raw.trim().toUpperCase() === lineCode));
    if (candidates.length > 0) {
      matchType = 'carrefourCode';
      log(`[matchProduct] Carrefour code match: ${carrefourCode} -> ${candidates.length} products`);
    }
  }
  
  // Step 3: No fuzzy matching - stop here
  if (candidates.length === 0) {
    return { match: 'missing', candidates: [], chosen: null, needsCreate: true };
  }
  
  // Single match - done
  if (candidates.length === 1) {
    return { match: matchType, candidates, chosen: candidates[0] };
  }
  
  // Duplicates - apply tie-breakers
  return resolveDuplicates(line, candidates, matchType, log);
}

/**
 * Resolve duplicate matches with tie-breakers (in order):
 * 1. Unit class (pieces vs weight/volume) - prefer line's unit
 * 2. VAT match
 * 3. Price match (±0.005)
 * 4. Exact normalized name match
 * 5. If all identical on name+unit+VAT+price -> lowest ID
 * 6. Otherwise -> conflict
 */
function resolveDuplicates(line, candidates, matchType, log = () => {}) {
  let remaining = [...candidates];
  const steps = [];
  
  // Tie-break 1: Unit class
  if (line.unitCode) {
    const lineUnitClass = normalizeUnit(line.unitCode);
    if (lineUnitClass) {
      const matchingUnit = remaining.filter(p => p.unit === lineUnitClass);
      if (matchingUnit.length > 0 && matchingUnit.length < remaining.length) {
        steps.push(`unit=${lineUnitClass}`);
        remaining = matchingUnit;
      }
    }
  }
  
  // Tie-break 2: VAT
  if (remaining.length > 1 && line.vat != null) {
    const matchingVat = remaining.filter(p => p.vat != null && Math.abs(p.vat - line.vat) < 0.01);
    if (matchingVat.length > 0 && matchingVat.length < remaining.length) {
      steps.push(`vat=${line.vat}%`);
      remaining = matchingVat;
    }
  }
  
  // Tie-break 3: Price
  if (remaining.length > 1 && line.price != null) {
    const matchingPrice = remaining.filter(p => p.price != null && Math.abs(p.price - line.price) < 0.005);
    if (matchingPrice.length > 0 && matchingPrice.length < remaining.length) {
      steps.push(`price=${line.price}`);
      remaining = matchingPrice;
    }
  }
  
  // Tie-break 4: Exact name
  if (remaining.length > 1 && line.name) {
    const lineName = norm(line.name);
    const matchingName = remaining.filter(p => norm(p.name) === lineName);
    if (matchingName.length > 0 && matchingName.length < remaining.length) {
      steps.push('exactName');
      remaining = matchingName;
    }
  }
  
  if (remaining.length === 1) {
    log(`[resolveDuplicates] Resolved to ${remaining[0].id} via ${steps.join(', ')}`);
    return { match: matchType + '+tieBreak', candidates, chosen: remaining[0], tieBreakSteps: steps };
  }
  
  // All identical on key attributes? Pick lowest ID
  if (remaining.length > 1) {
    const allSame = remaining.every(p => 
      norm(p.name || '') === norm(remaining[0].name || '') &&
      p.unit === remaining[0].unit &&
      (p.vat === remaining[0].vat || (p.vat == null && remaining[0].vat == null)) &&
      (p.price === remaining[0].price || (p.price == null && remaining[0].price == null) || 
       (Number.isFinite(p.price) && Number.isFinite(remaining[0].price) && Math.abs(p.price - remaining[0].price) < 0.005))
    );
    
    if (allSame) {
      const chosen = remaining.sort((a, b) => Number(a.id) - Number(b.id))[0];
      log(`[resolveDuplicates] All ${remaining.length} identical, picked lowest ID ${chosen.id}`);
      return {
        match: matchType + '+lowestId',
        candidates,
        chosen,
        duplicatesIgnored: remaining.filter(p => p.id !== chosen.id).map(p => p.id),
      };
    }
  }
  
  // Still multiple? Conflict
  log(`[resolveDuplicates] Conflict: ${remaining.length} products after tie-breaks`);
  return {
    match: 'conflict',
    candidates: remaining,
    chosen: null,
    reason: `${remaining.length} products match but differ on key attributes`,
  };
}

/**
 * Propose fixes for chosen product: set Cod=EAN if empty, Descriere=CF code if empty.
 * Never overwrite existing non-empty values.
 */
// R2.4-b: Only propose when matched by NEITHER EAN NOR CF code
function proposeFix(product, line, matchType, log = () => {}) {
  const fixes = [];
  
  // R2.4-b: Don't propose fixes if product already matched by EAN, CF code, or pin
  if (['ean', 'carrefourCode', 'pin'].includes(matchType)) {
    log(`[proposeFix] Product ${product.id}: no fixes (already matched by ${matchType})`);
    return null;
  }
  
  // Check if Cod is empty or only has non-EAN codes
  const hasEanInCod = product.codes.some(c => c.col.match(/^Cod/i) && c.gtin);
  if (!hasEanInCod && line.ean) {
    // Only propose if account uses product codes (Cod column visible)
    const hasCodeColumn = product._raw && Object.keys(product._raw).some(k => /^Cod(\s+produs)?$/i.test(k));
    if (hasCodeColumn) {
      fixes.push({ field: 'Cod', from: null, to: line.ean, reason: 'EAN missing in Cod' });
    }
  }
  
  // Check if Descriere has Carrefour code
  const hasCarrefourCodeInDescriere = product.codes.some(c => 
    c.col.match(/descriere/i) && 
    line.carrefourCode && 
    c.raw.trim().toUpperCase() === String(line.carrefourCode).trim().toUpperCase()
  );
  if (!hasCarrefourCodeInDescriere && line.carrefourCode) {
    // Only propose if Descriere column exists and is empty
    const descriereEmpty = !product._raw?.Descriere || !String(product._raw.Descriere).trim();
    if (descriereEmpty) {
      fixes.push({ field: 'Descriere', from: null, to: `EAN ${line.ean || ''} CF ${line.carrefourCode}`.trim(), reason: 'CF code missing' });
    }
  }
  
  if (fixes.length > 0) {
    log(`[proposeFix] Product ${product.id}: ${fixes.length} fixes proposed`);
  }
  
  return fixes.length > 0 ? { productId: product.id, fixes } : null;
}

/**
 * Plan for creating a missing product in SmartBill nomenclator.
 * Default: nomenclatorAutoCreate=true for generic profiles, false for delios/pure-therapy.
 * Price: line net price (must be >0, SmartBill rejects 0).
 * Unit: from profile carrefourUnit mapping or line unitCode, default 'A' (not hard-coded PCE).
 * Descriere: include both EAN and CF code for searchability.
 */
function planAutoCreate(line, profile, log = () => {}) {
  const { name, ean, carrefourCode, vat, price, unitCode } = line;
  
  // Unit: from profile mapping or line, default 'A' (generic piece)
  let unit = 'A'; // Default instead of 'PCE'
  if (profile.cfg?.smartbill?.carrefourUnit) {
    unit = profile.cfg.smartbill.carrefourUnit;
  } else if (unitCode) {
    unit = unitCode;
  }
  
  // Price: must be >0 (SmartBill rejects 0)
  const netPrice = price != null && price > 0 ? price : null;
  if (!netPrice) {
    throw Object.assign(new Error(`[planAutoCreate] Cannot create "${name}": price must be >0 (got ${price})`), { code: 'NEEDS_HUMAN' });
  }
  
  // Descriere: include both EAN and CF code
  let descriere = '';
  if (ean && carrefourCode) {
    descriere = `EAN ${ean} CF ${carrefourCode}`;
  } else if (ean) {
    descriere = `EAN ${ean}`;
  } else if (carrefourCode) {
    descriere = `CF ${carrefourCode}`;
  }
  
  const plan = {
    Denumire: name,
    Cod: ean || carrefourCode || '', // EAN preferred, fallback to CF code
    Descriere: descriere,
    'U.M.': unit,
    'Tip produs': '', // Let SmartBill default
    // R2.4-a: real SmartBill VAT option label is '11 %' (with space), not '11%'
    'Cota TVA': vat != null ? `${vat} %` : '11 %',
    Pret: netPrice,
    Moneda: 'RON',
  };
  
  log(`[planAutoCreate] ${name}: Cod=${plan.Cod}, Descriere=${plan.Descriere}, U.M.=${plan['U.M.']}, VAT=${plan['Cota TVA']}, Price=${plan.Pret}`);
  
  return plan;
}

/**
 * Create a product in SmartBill nomenclator via web UI (REAL selectors from DOM dumps).
 * Opens #add-product-modal, fills fields, saves via POST /nomenclator/produse/ajax/ with addProduct=.
 * Returns { created: true } or throws. Price must be >0.
 */
async function createProduct(page, guard, plan, { log = () => {} } = {}) {
  const BASE = 'https://cloud.smartbill.ro';
  const dismissCookies = async () => {
    const b = await page.locator('#onetrust-accept-btn-handler').first();
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  };
  
  if (!(plan.Pret > 0)) {
    throw Object.assign(new Error(`[createProduct] Price must be >0 (got ${plan.Pret}). SmartBill rejects price 0.`), { code: 'NEEDS_HUMAN' });
  }
  
  log(`[createProduct] Creating: ${plan.Denumire} (price ${plan.Pret})`);
  
  // Navigate to products page
  await page.goto(`${BASE}/nomenclator/produse/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  await dismissCookies();
  
  // Click #show_add_product_modal to open modal
  await page.locator('#show_add_product_modal').click({ timeout: 10000 });
  await page.waitForTimeout(1500);
  
  // Wait for #add-product-modal visible
  await page.waitForSelector('#add-product-modal', { state: 'visible', timeout: 10000 });
  
  // Fill fields (real IDs from DOM dump)
  await page.locator('#add_product_name').fill(plan.Denumire);
  await page.locator('#add_product_description').fill(plan.Descriere || '');
  
  // R3.7-1: Code field visibility determines Cod usage
  // WITH Cod field: fill with plan.Cod (usually EAN)
  // WITHOUT Cod field: skip (Descriere contains "EAN xxx CF yyy" tokenized format)
  const codeField = page.locator('#product_code');
  if (await codeField.isVisible().catch(() => false)) {
    await codeField.fill(plan.Cod || '');
  }
  
  // Price (required >0)
  await page.locator('#add_product_price').fill(String(plan.Pret));
  
  // Unit: autocomplete text input (type + pick suggestion)
  await page.locator('#add_product_um').fill(plan['U.M.']);
  await page.waitForTimeout(800);
  // Pick exact match from autocomplete
  const unitItem = page.locator('ul.ui-autocomplete:visible li.ui-menu-item').filter({ hasText: new RegExp(`^\\s*${plan['U.M.'].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) });
  if (await unitItem.count() > 0) {
    await unitItem.first().click();
    await page.waitForTimeout(500);
  }
  
  // Currency: select by label "RON - Leu"
  await page.locator('#add_product_currency').selectOption({ label: 'RON - Leu' });
  
  // VAT: select by label (e.g. "11 %")
  const vatLabel = String(plan['Cota TVA']).includes('%') ? plan['Cota TVA'] : `${plan['Cota TVA']} %`;
  await page.locator('#add_product_vat_code').selectOption({ label: vatLabel });
  
  // VAT included radio: default is usually "nu" (price without VAT), leave as is or set
  
  // Guard: allow POST /nomenclator/produse/ajax/ with body addProduct=
  const originalWriteRe = guard.writeRe;
  guard.writeRe = req => {
    const url = new URL(req.url());
    if (!/^\/nomenclator\/produse\/ajax\/?$/i.test(url.pathname)) return false;
    const body = req.postData() || '';
    return body.includes('addProduct=');
  };
  
  // R2.4-e: record guard.blocked.length before click
  const blockedBefore = guard.blocked.length;
  
  try {
    // Click save: a#add_product
    const respP = page.waitForResponse(r => r.request().method() === 'POST' && /\/nomenclator\/produse\/ajax\/?$/.test(new URL(r.url()).pathname) && (r.request().postData() || '').includes('addProduct='), { timeout: 30000 }).catch(() => null);
    await page.locator('a#add_product').click({ timeout: 10000 });
    const resp = await respP;
    await page.waitForTimeout(2000).catch(() => {}); // R3: may throw if page closed by guard
    
    // R2.4-e: check if write was blocked (guard.blocked grew)
    if (guard.blocked.length > blockedBefore) {
      const blocked = guard.blocked.slice(blockedBefore);
      throw new Error(`[createProduct] Write blocked by guard: ${JSON.stringify(blocked.map(b => b.url))}`);
    }
    
    // Check response
    if (!resp) {
      throw new Error(`[createProduct] No response from SmartBill (save may have failed)`);
    }
    
    const json = await resp.json().catch(() => null);
    if (json && json.successfully === false) {
      // R7: Alexandru §4 fix - tighter regex for duplicate name detection
      const msg = json.message || json.error || JSON.stringify(json);
      // Match specific duplicate/exists patterns, not just any mention of "name"
      if (/(nume|name).*(deja|exista|duplicat)|duplicat.*(nume|name)|(produs|product).*(exista|exist)/i.test(msg)) {
        throw Object.assign(new Error(
          `SmartBill refuza produsul "${plan.Denumire}" (posibil: exista deja un produs cu acelasi nume). ` +
          `Verifica Nomenclatoare > Produse in SmartBill. Detalii: ${msg}`
        ), { code: 'NEEDS_HUMAN' });
      }
      throw new Error(`[createProduct] SmartBill rejected: ${msg}`);
    }
    
    log(`[createProduct] Created: ${plan.Denumire}`);
    
    return { created: true };
  } finally {
    // R3 E2c: always restore guard.writeRe, even if page closed or error thrown
    guard.writeRe = originalWriteRe;
  }
}

/**
 * Fix existing product: set Cod=EAN if Cod empty, Descriere=CF code if Descriere empty.
 * Never overwrites non-empty values. Uses REAL selectors: #view-edit-modal, .editBtn clicked twice.
 */
async function fixProduct(page, guard, productId, fixes, { name = null, log = () => {} } = {}) {
  const BASE = 'https://cloud.smartbill.ro';
  const dismissCookies = async () => {
    const b = await page.locator('#onetrust-accept-btn-handler').first();
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  };
  
  log(`[fixProduct] Fixing product ${productId}: ${fixes.length} changes`);
  
  // Navigate to products page
  await page.goto(`${BASE}/nomenclator/produse/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  await dismissCookies();
  
  // R4.7-3 / R5.6-1: HTML-decode name (snapshot may have &#x27; entities)
  // Inline decoder (no 'he' dependency): handles &#xHH; &#DD; &quot; &apos; &lt; &gt; &amp;
  const decodeEntities = s => String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const decodedName = name ? decodeEntities(name) : null;
  const searchField = page.locator('#search_field');
  
  if (decodedName && await searchField.isVisible().catch(() => false)) {
    // Search by name first (SmartBill's quick search filters Denumire/Descriere/Cod)
    await searchField.fill(decodedName);
    // Wait for list reload (DataTables POST to /nomenclator/produse/ajax/)
    await page.waitForResponse(r => r.url().includes('/nomenclator/produse/ajax/') && r.request().method() === 'POST', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1000);
  }
  
  // Click edit link a.nom_edit[value=productId]
  let editLink = page.locator(`a.nom_edit[value="${productId}"]`);
  
  // R4.7-3: If not found by name, retry by code token (fallback)
  if (await editLink.count() === 0 && fixes.length > 0) {
    const codeToken = fixes.find(f => f.to && f.to.length >= 6)?.to;
    if (codeToken && await searchField.isVisible()) {
      log(`[fixProduct] Not found by name "${decodedName}", retrying by code ${codeToken}`);
      await searchField.fill(codeToken);
      await page.waitForResponse(r => r.url().includes('/nomenclator/produse/ajax/') && r.request().method() === 'POST', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(1000);
      editLink = page.locator(`a.nom_edit[value="${productId}"]`);
    }
  }
  
  if (await editLink.count() === 0) {
    throw new Error(`[fixProduct] Product ${productId} "${decodedName || '?'}" not found in list (after search)`);
  }
  await editLink.click({ timeout: 10000 });
  await page.waitForTimeout(1500);
  
  // Wait for #view-edit-modal visible (opens in READ-ONLY mode first)
  await page.waitForSelector('#view-edit-modal', { state: 'visible', timeout: 10000 });
  
  // Click .editBtn first time: "Modifica produs" (enables edit mode)
  const editBtn = page.locator('.editBtn').first();
  await editBtn.click({ timeout: 10000 });
  await page.waitForTimeout(1000);
  
  // Guard: save original writeRe before any changes (needed for early return case)
  const originalWriteRe = guard.writeRe;
  
  // Now fields are editable, apply fixes; R2.4-d: track if anything actually changed
  let actualChanges = 0;
  for (const fix of fixes) {
    if (fix.field === 'Cod') {
      const el = page.locator('#view_product_code');
      // R2.4-d: check if field is visible (account without product codes has #view_product_code hidden)
      if (await el.isVisible().catch(() => false)) {
        const current = await el.inputValue();
        if (!current || !current.trim()) {
          await el.fill(fix.to);
          log(`[fixProduct] Set Cod=${fix.to}`);
          actualChanges++;
        } else {
          log(`[fixProduct] Cod already set to "${current}", not overwriting`);
        }
      } else {
        log(`[fixProduct] Cod field hidden (account without product codes), skipping`);
      }
    } else if (fix.field === 'Descriere') {
      const el = page.locator('#view_product_description');
      if (await el.isVisible().catch(() => false)) {
        const current = await el.inputValue();
        if (!current || !current.trim()) {
          await el.fill(fix.to);
          log(`[fixProduct] Set Descriere=${fix.to}`);
          actualChanges++;
        } else {
          log(`[fixProduct] Descriere already set to "${current}", not overwriting`);
        }
      }
    }
  }
  
  // R2.4-d: skip save if nothing changed (no-op write)
  if (actualChanges === 0) {
    log(`[fixProduct] No fields changed, closing modal without save`);
    // Close modal without saving (click cancel or just navigate away)
    const closeBtn = page.locator('#view-edit-modal .modal-header .close, #view-edit-modal button').filter({ hasText: /cancel|inchide|close/i }).first();
    if (await closeBtn.count() > 0) {
      await closeBtn.click().catch(() => {});
    }
    return { fixed: false, noop: true, productId };
  }
  
  // Guard: allow POST /nomenclator/produse/ajax/ with body editProduct=
  guard.writeRe = req => {
    const url = new URL(req.url());
    if (!/^\/nomenclator\/produse\/ajax\/?$/i.test(url.pathname)) return false;
    const body = req.postData() || '';
    return body.includes('editProduct=');
  };
  
  // R2.4-e: record guard.blocked.length before click (not timestamp comparison - at is ISO string)
  const blockedBefore = guard.blocked.length;
  
  try {
    // Click .editBtn second time: "Salveaza produs"
    const respP = page.waitForResponse(r => r.request().method() === 'POST' && /\/nomenclator\/produse\/ajax\/?$/.test(new URL(r.url()).pathname) && (r.request().postData() || '').includes('editProduct='), { timeout: 30000 }).catch(() => null);
    await editBtn.click({ timeout: 10000 });
    const resp = await respP;
    await page.waitForTimeout(2000).catch(() => {}); // R3: may throw if page closed by guard
    
    // R2.4-e: check if write was blocked (guard.blocked grew)
    if (guard.blocked.length > blockedBefore) {
      const blocked = guard.blocked.slice(blockedBefore);
      throw new Error(`[fixProduct] Write blocked by guard: ${JSON.stringify(blocked.map(b => b.url))}`);
    }
    
    // Check response
    if (!resp) {
      throw new Error(`[fixProduct] No response from SmartBill (save may have failed)`);
    }
    
    const json = await resp.json().catch(() => null);
    if (json && json.successfully === false) {
      throw new Error(`[fixProduct] SmartBill rejected: ${JSON.stringify(json)}`);
    }
    
    log(`[fixProduct] Fixed product ${productId}`);
    
    return { fixed: true, productId, fixes };
  } finally {
    // R3 E1c: always restore guard.writeRe, even if page closed or error thrown
    guard.writeRe = originalWriteRe;
  }
}

/**
 * Re-read product list and verify exactly one match by EAN OR CF code (not just EAN).
 * Returns the matched product or throws if 0 or >1 found.
 * Fix (PR7-REVIEW §4): match by name + (EAN or CF code in any cell), not just EAN.
 */
async function verifyProductCreated(page, line, { log = () => {} } = {}) {
  const BASE = 'https://cloud.smartbill.ro';
  
  log(`[verifyProductCreated] Re-reading products to verify: ${line.name}`);
  
  // Re-read the product list
  const { readList, rowsToObjects } = require('./discoverSmartbill');
  const prod = await readList(page, '/nomenclator/produse/', '/nomenclator/produse/ajax/', { length: 2000 });
  const products = rowsToObjects(prod);
  
  // R3.7-1: Use matchProduct for consistent matching logic (not includes())
  const catalog = normalizeCatalog(products, log);
  // R4.7-4: third param is pins (for pinned IDs), not log
  const result = matchProduct(line, catalog, {});
  
  if (result.match === 'missing') {
    throw Object.assign(
      new Error(`[verifyProductCreated] STOP: Re-read found 0 products matching EAN ${line.ean} or CF ${line.carrefourCode} for "${line.name}". Create may have failed.`),
      { code: 'NEEDS_HUMAN' }
    );
  }
  
  // R4.7-4: matchProduct returns 'conflict' (not 'ambiguous')
  if (result.match === 'conflict') {
    const ids = result.candidates.map(p => `${p.id} ${p.name}`).join(', ');
    throw Object.assign(
      new Error(`[verifyProductCreated] STOP: Re-read found ${result.candidates.length} products matching: ${ids}. Duplicates exist.`),
      { code: 'NEEDS_HUMAN' }
    );
  }
  
  log(`[verifyProductCreated] ✓ Verified: ${result.match} match (ID ${result.chosen.id})`);
  
  return result.chosen;
}

module.exports = {
  gtin,
  normalizeCatalog,
  matchProduct,
  resolveDuplicates,
  proposeFix,
  planAutoCreate,
  createProduct,
  fixProduct,
  verifyProductCreated,
  normalizeUnit,
  isCodeLike,
};
