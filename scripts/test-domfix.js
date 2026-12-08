#!/usr/bin/env node
'use strict';
/**
 * DOM Fixture Test: createProduct/fixProduct with real SmartBill modal HTML
 * served over HTTPS as cloud.smartbill.ro, real Guard attached, 425-row catalog with paging.
 * 
 * This replaces test-nomenclator-create-fix.js (which had stale mocks).
 * Run: node scripts/test-domfix.js
 */

// Import and run the actual test from test-data/domfix/
const path = require('path');
const testPath = path.join(__dirname, '../test-data/domfix/test-domfix.js');

console.log('=== DOM Fixture Tests (Real SmartBill Modals) ===\n');
require(testPath);
