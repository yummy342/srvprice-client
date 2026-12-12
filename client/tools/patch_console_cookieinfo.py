#!/usr/bin/env python3
"""Patch srvprice web/console.html: per-platform cookie count/account/machine/IP display.

Usage: python3 patch_console_cookieinfo.py <root>
Exact-string anchored; backs up console.html.bak-cookieinfo-<ts>; idempotent by marker.
"""
import os
import shutil
import sys
import time

TS = time.strftime("%Y%m%d%H%M%S")


def replace_once(path, old, new, label):
    with open(path, "r", encoding="utf-8") as f:
        s = f.read()
    n = s.count(old)
    if n != 1:
        raise SystemExit("ANCHOR_FAIL %s: found %d" % (label, n))
    with open(path, "w", encoding="utf-8") as f:
        f.write(s.replace(old, new, 1))
    print("PATCHED", label)


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: patch_console_cookieinfo.py <root>")
    p = os.path.join(sys.argv[1], "web", "console.html")
    with open(p, "r", encoding="utf-8") as f:
        s = f.read()
    if "cookieMachines" in s and "cookieAcct(" in s:
        print("SKIP console.html (already patched)")
        return
    shutil.copy2(p, p + ".bak-cookieinfo-" + TS)

    replace_once(p, '<div id="cookieGroups"></div>',
                 '<div id="cookieGroups"></div>\n<div id="cookieMachines"></div>',
                 "console:machines_container")

    helpers = '''function cookieAcct(x){return x.account_display||x.account_id||x.account_id_hash||"-"}
function cookieCount(x){return x.cookie_count!=null?String(x.cookie_count):"-"}
function cookieMachine(x){return (x.machine_hostname||"-")+(x.machine_hash?" / "+String(x.machine_hash).slice(0,8):"")}
function cookieIp(x){var a=x.machine_ip||x.client_public_ip||"-";var b=(x.client_public_ip&&x.machine_ip&&x.client_public_ip!==x.machine_ip)?"（客户端提示 "+x.client_public_ip+"）":"";return a+b}
'''
    replace_once(p, "function renderCookies(){", helpers + "function renderCookies(){", "console:helpers")

    old_row = '''   html+='<div class="row"><div><h3>'+esc(x.platform)+'</h3><p>上次检查 '+esc((x.checked_at||"").replace("T"," ").slice(0,16))+(x.detail?" · "+esc(x.detail):"")+'</p></div>'+cookiePill(x.status)+'</div>';'''
    new_row = '''   html+='<div class="row"><div><h3>'+esc(x.platform)+'</h3><p>账号 '+esc(cookieAcct(x))+' · cookie '+esc(cookieCount(x))+' · 机器 '+esc(cookieMachine(x))+' · IP '+esc(cookieIp(x))+' · 上次 '+esc((x.reported_at||x.checked_at||"").replace("T"," ").slice(0,16))+(x.detail?" · "+esc(x.detail):"")+'</p></div>'+cookiePill(x.status)+'</div>';'''
    replace_once(p, old_row, new_row, "console:row_fields")

    old_tail = ' document.getElementById("cookieGroups").innerHTML=html;'
    new_tail = ''' document.getElementById("cookieGroups").innerHTML=html;
 var mm={};c.forEach(function(x){var k=x.machine_hash||x.machine_ip||"";if(!k)return;var e=mm[k]||(mm[k]={host:x.machine_hostname||"-",ip:x.machine_ip||x.client_public_ip||"-",n:0});e.n++});
 var mhtml="";Object.keys(mm).forEach(function(k){var e=mm[k];mhtml+='<div class="row"><div><h3>'+esc(e.host)+'</h3><p>机器 '+esc(String(k).slice(0,8))+' · IP '+esc(e.ip)+' · '+e.n+' 个平台上报</p></div></div>'});
 var mEl=document.getElementById("cookieMachines");if(mEl)mEl.innerHTML=mhtml?'<div class="card"><div class="card-h"><h2>上报机器</h2><span>'+Object.keys(mm).length+' 台</span></div>'+mhtml+'</div>':'';'''
    replace_once(p, old_tail, new_tail, "console:machine_summary")
    print("OK console.html")


if __name__ == "__main__":
    main()
