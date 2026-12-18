#!/usr/bin/env node
'use strict';

// 视频多账号发布 MCP（stdio）。给 WorkBuddy / Claude Code / Codex 等 agent 通过 MCP 调用。
const server = require('../lib/video_mcp_server');
server.serve();
