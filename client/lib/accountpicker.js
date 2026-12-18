'use strict';

/* 账号选择弹窗（Windows WinForms 多选/单选），给发布和切换账号用。
   - 只接收账号名/平台名/展示标签，不接触 cookie 值。
   - 发布：多选矩阵行（账号 × 平台），默认全选；返回 [{account, platform}]。
   - 切换：单选逻辑账号（跨平台一组），返回账号名。
   - 无测试后门：必须由用户在桌面弹窗中确认，不能靠环境变量跳过。 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const videoaccounts = require('./videoaccounts');

const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$data = Get-Content -Raw -Encoding UTF8 $env:SRV_PICK_IN | ConvertFrom-Json
$form = New-Object System.Windows.Forms.Form
$form.Text = [string]$data.title
$form.ClientSize = New-Object System.Drawing.Size(600, 480)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$list = $null
if ($data.multi) {
  $list = New-Object System.Windows.Forms.CheckedListBox
  $list.CheckOnClick = $true
  foreach ($it in $data.items) { [void]$list.Items.Add([string]$it.label, [bool]$it.checked) }
} else {
  $list = New-Object System.Windows.Forms.ListBox
  foreach ($it in $data.items) { [void]$list.Items.Add([string]$it.label) }
  if ($list.Items.Count -gt 0) { $list.SelectedIndex = 0 }
  $list.Add_DoubleClick({ if ($list.SelectedIndex -ge 0) { $form.DialogResult = [System.Windows.Forms.DialogResult]::OK; $form.Close() } })
}
$list.Dock = 'Fill'
$list.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$panel = New-Object System.Windows.Forms.Panel
$panel.Dock = 'Bottom'
$panel.Height = 50
$form.Controls.Add($list)
$form.Controls.Add($panel)
$btnW = 88
$btnH = 30
$x = $form.ClientSize.Width - $btnW - 12
$btnOk = New-Object System.Windows.Forms.Button
$btnOk.Text = '确定'
$btnOk.Size = New-Object System.Drawing.Size($btnW, $btnH)
$btnOk.Location = New-Object System.Drawing.Point($x, 10)
$btnOk.Add_Click({ $form.DialogResult = [System.Windows.Forms.DialogResult]::OK; $form.Close() })
$panel.Controls.Add($btnOk)
$x = $x - $btnW - 8
$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = '取消'
$btnCancel.Size = New-Object System.Drawing.Size($btnW, $btnH)
$btnCancel.Location = New-Object System.Drawing.Point($x, 10)
$btnCancel.Add_Click({ $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $form.Close() })
$panel.Controls.Add($btnCancel)
$form.CancelButton = $btnCancel
if ($data.multi) {
  $x = $x - $btnW - 8
  $btnAll = New-Object System.Windows.Forms.Button
  $btnAll.Text = '全选'
  $btnAll.Size = New-Object System.Drawing.Size($btnW, $btnH)
  $btnAll.Location = New-Object System.Drawing.Point($x, 10)
  $btnAll.Add_Click({ for ($i = 0; $i -lt $list.Items.Count; $i++) { $list.SetItemChecked($i, $true) } })
  $panel.Controls.Add($btnAll)
  $x = $x - $btnW - 8
  $btnNone = New-Object System.Windows.Forms.Button
  $btnNone.Text = '全不选'
  $btnNone.Size = New-Object System.Drawing.Size($btnW, $btnH)
  $btnNone.Location = New-Object System.Drawing.Point($x, 10)
  $btnNone.Add_Click({ for ($i = 0; $i -lt $list.Items.Count; $i++) { $list.SetItemChecked($i, $false) } })
  $panel.Controls.Add($btnNone)
}
$res = $form.ShowDialog()
$selected = @()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  if ($data.multi) {
    for ($i = 0; $i -lt $list.Items.Count; $i++) {
      if ($list.GetItemChecked($i)) { $selected += [string]$data.items[$i].id }
    }
  } else {
    if ($list.SelectedIndex -ge 0) { $selected += [string]$data.items[$list.SelectedIndex].id }
  }
}
$outObj = @{ ok = ($res -eq [System.Windows.Forms.DialogResult]::OK); selected = @($selected) }
$outObj | ConvertTo-Json -Depth 5 -Compress | Set-Content -Encoding UTF8 -Path $env:SRV_PICK_OUT
`;

const CONFIRM_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$data = Get-Content -Raw -Encoding UTF8 $env:SRV_CONFIRM_IN | ConvertFrom-Json
$r = [System.Windows.Forms.MessageBox]::Show([string]$data.text, [string]$data.title, [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
$val = if ($r -eq [System.Windows.Forms.DialogResult]::Yes) { 'yes' } else { 'no' }
[System.IO.File]::WriteAllText($env:SRV_CONFIRM_OUT, $val)
`;

function runDialog({ title, items, multi }) {
  if (!items.length) return Promise.resolve({ ok: false, selected: [] });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-pick-'));
  const inFile = path.join(tmp, 'in.json');
  const outFile = path.join(tmp, 'out.json');
  const ps1 = path.join(tmp, 'pick.ps1');
  try {
    fs.writeFileSync(inFile, JSON.stringify({ title, items, multi: !!multi }), 'utf8');
    fs.writeFileSync(ps1, '﻿' + PS_SCRIPT, 'utf8');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ps1], {
      env: Object.assign({}, process.env, { SRV_PICK_IN: inFile, SRV_PICK_OUT: outFile }),
      timeout: 30 * 60 * 1000,
      encoding: 'utf8',
      windowsHide: false,
    });
    let out = null;
    try { out = JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^﻿/, '')); } catch (_) {}
    if (!out) {
      const err = (r && (r.stderr || (r.error && r.error.message))) || '账号选择窗口启动失败';
      throw new Error('账号选择窗口启动失败：' + String(err).slice(0, 300));
    }
    return Promise.resolve({ ok: !!out.ok, selected: Array.isArray(out.selected) ? out.selected.map(String) : (out.selected ? [String(out.selected)] : []) });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

async function confirmDialog({ title = '请确认', text = '' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-confirm-'));
  const inFile = path.join(tmp, 'in.json');
  const outFile = path.join(tmp, 'out.txt');
  const ps1 = path.join(tmp, 'confirm.ps1');
  try {
    fs.writeFileSync(inFile, JSON.stringify({ title, text }), 'utf8');
    fs.writeFileSync(ps1, '﻿' + CONFIRM_PS, 'utf8');
    spawnSync('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ps1], {
      env: Object.assign({}, process.env, { SRV_CONFIRM_IN: inFile, SRV_CONFIRM_OUT: outFile }),
      timeout: 10 * 60 * 1000,
      encoding: 'utf8',
      windowsHide: false,
    });
    let val = '';
    try { val = fs.readFileSync(outFile, 'utf8').trim(); } catch (_) {}
    return { ok: val === 'yes', cancelled: val !== 'yes' };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

async function pickTargets({ platforms = null, title = '选择发布账号（可多选）', preselectAll = true } = {}) {
  const mx = videoaccounts.matrix();
  const plist = platforms == null ? [] : (Array.isArray(platforms) ? platforms : String(platforms).split(','))
    .map((s) => String(s || '').trim()).filter(Boolean);
  const allow = plist.length ? new Set(plist) : null;
  const items = [];
  const order = [];
  for (const slot of mx.slots) {
    for (const p of slot.platforms) {
      if (allow && !allow.has(p)) continue;
      const pname = (videoaccounts.PLATFORMS[p] && videoaccounts.PLATFORMS[p].name) || p;
      const id = slot.account + '\t' + p;
      items.push({ id, label: slot.slot + '. ' + slot.account + '  ·  ' + pname + '  (' + (slot.cookie_counts[p] || 0) + ' cookie)', checked: !!preselectAll });
      order.push(id);
    }
  }
  if (!items.length) return { ok: false, cancelled: false, targets: [], error: '还没有可发布的账号 cookie 快照；先 video accounts save <账号名>' };
  const res = await runDialog({ title, items, multi: true });
  if (!res.ok) return { ok: false, cancelled: true, targets: [] };
  const chosen = new Set(res.selected);
  const targets = [];
  for (const id of order) {
    if (!chosen.has(id)) continue;
    const [account, platform] = id.split('\t');
    targets.push({ account, platform });
  }
  if (!targets.length) return { ok: false, cancelled: false, targets: [], error: '没有勾选任何账号' };
  return { ok: true, targets };
}

async function pickAccount({ title = '选择要切换的账号' } = {}) {
  const mx = videoaccounts.matrix();
  const items = mx.slots.map((slot) => ({
    id: slot.account,
    label: slot.slot + '. ' + slot.account + '  [' + slot.platforms.map((p) => (videoaccounts.PLATFORMS[p] && videoaccounts.PLATFORMS[p].name) || p).join(' / ') + ']',
  }));
  if (!items.length) return { ok: false, cancelled: false, error: '还没有账号 cookie 快照；先 video accounts save <账号名>' };
  const res = await runDialog({ title, items, multi: false });
  if (!res.ok) return { ok: false, cancelled: true };
  const account = res.selected[0];
  if (!account) return { ok: false, cancelled: false, error: '没有选择账号' };
  return { ok: true, account };
}

module.exports = { pickTargets, pickAccount, confirmDialog };
