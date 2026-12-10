'use strict';

// 固定管路定义读取口：MCP、marketing demo、测试都从这里取步骤，避免三处手写漂移。

const fs = require('fs');
const path = require('path');

const MARKETING_FILE = path.join(__dirname, '..', 'pipelines', 'marketing-publish.json');

function loadMarketing() {
  return JSON.parse(fs.readFileSync(MARKETING_FILE, 'utf8'));
}

function stepIds() {
  return (loadMarketing().steps || []).map((s) => s.id);
}

module.exports = { MARKETING_FILE, loadMarketing, stepIds };
