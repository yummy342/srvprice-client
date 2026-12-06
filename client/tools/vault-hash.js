#!/usr/bin/env node
'use strict';
// 只输出某个 env 变量的 sha256（用于本地/远端比对，不泄露值）
const crypto = require('crypto');
const name = process.argv[2];
const v = process.env[name] || '';
if (!v) process.exit(1); // 没有值就什么都不输出，调用方按“空条目”处理
process.stdout.write(crypto.createHash('sha256').update(v).digest('hex'));
