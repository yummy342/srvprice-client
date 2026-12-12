#!/usr/bin/env python3
"""Apply cookie/console metadata changes to a srvprice source tree (staging or prod).

Usage: python3 patch_cookie_console.py <root> [--console-only]
- accounts_store.py: migration v8 + extended set_cookie_status (nullable enrich fields)
- web_server.py: extension cookie-status enrichment + POST /api/console/cookie-report
- web/console.html: (optional) console rendering patch is applied by a separate script/step
Every replacement is assertion-style: exact anchor must exist, and an already-patched
marker skips instead of double-applying. Backups: <file>.bak-cookieinfo-<ts>.
"""
import os
import re
import shutil
import sys
import time

TS = time.strftime("%Y%m%d%H%M%S")


def backup(path):
    bak = path + ".bak-cookieinfo-" + TS
    if not os.path.exists(bak):
        shutil.copy2(path, bak)
    return bak


def replace_once(path, old, new, label):
    with open(path, "r", encoding="utf-8") as f:
        s = f.read()
    n = s.count(old)
    if n != 1:
        raise SystemExit("ANCHOR_FAIL %s: found %d" % (label, n))
    with open(path, "w", encoding="utf-8") as f:
        f.write(s.replace(old, new, 1))
    print("PATCHED", label)


def patch_accounts(root):
    p = os.path.join(root, "accounts_store.py")
    with open(p, "r", encoding="utf-8") as f:
        s = f.read()
    if "cookie_count" in s and "COALESCE(%s,account_by)" in s:
        print("SKIP accounts_store.py (already patched)")
        return
    backup(p)

    # 1) helper for PG ADD COLUMN IF NOT EXISTS
    old_head = "SCHEMA_MIGRATIONS = [(1, []),"
    new_head = '_PGIF = "IF NOT EXISTS " if is_pg() else ""\nSCHEMA_MIGRATIONS = [(1, []),'
    replace_once(p, old_head, new_head, "accounts:_PGIF")

    # 2) migration v8
    old_v7 = ('                     (7, ["ALTER TABLE marketing_orders ADD COLUMN %spay_url TEXT"\n'
              '                          % ("IF NOT EXISTS " if is_pg() else "")])]')
    cols = [
        ("account_by", "TEXT"),
        ("account_id", "TEXT"),
        ("account_id_hash", "TEXT"),
        ("account_display", "TEXT"),
        ("cookie_count", "INTEGER"),
        ("machine_hostname", "TEXT"),
        ("machine_hash", "TEXT"),
        ("machine_ip", "TEXT"),
        ("client_public_ip", "TEXT"),
        ("source", "TEXT"),
        ("reported_at", "TEXT"),
    ]
    v8_lines = []
    for name, typ in cols:
        v8_lines.append('                     "ALTER TABLE cookie_status ADD COLUMN %%s%s %s" %% _PGIF'
                        % (name, typ))
    new_v7 = ('                     (7, ["ALTER TABLE marketing_orders ADD COLUMN %spay_url TEXT"\n'
              '                          % ("IF NOT EXISTS " if is_pg() else "")]),\n'
              '                     # v8: 每平台 cookie 元数据（数量/账号/机器/IP），全部可空、只增列\n'
              '                     (8, [\n' + ",\n".join(v8_lines) + "\n                     ])]")
    replace_once(p, old_v7, new_v7, "accounts:migration_v8")

    # 3) extended set_cookie_status
    old_fn = '''def set_cookie_status(user_id, set_id, board, platform, status, detail=None,
                      checked_at=None):
    if status not in ("ok", "warn", "bad"):
        raise ValueError("bad status")
    ts = now(); checked_at = checked_at or ts
    with _db() as c:
        row = _one(c.execute(
            "SELECT id FROM cookie_status WHERE user_id=%s AND set_id=%s AND platform=%s"
            % ((_ph(),) * 3), (user_id, set_id, platform)))
        if row:
            c.execute(
                "UPDATE cookie_status SET board=%s,status=%s,detail=%s,checked_at=%s "
                "WHERE id=%s AND user_id=%s" % ((_ph(),) * 6),
                (board, status, detail, checked_at, row["id"], user_id))
        else:
            c.execute(
                "INSERT INTO cookie_status(id,user_id,set_id,board,platform,status,detail,"
                "checked_at,created_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)" % ((_ph(),) * 9),
                (new_id(), user_id, set_id, board, platform, status, detail, checked_at, ts))
'''
    new_fn = '''def _cookie_clip(v, n):
    if v is None:
        return None
    s = str(v).strip()
    return s[:n] if s else None


def set_cookie_status(user_id, set_id, board, platform, status, detail=None,
                      checked_at=None, *, account=None, cookie_count=None,
                      machine=None, machine_ip=None, client_public_ip=None,
                      source=None, reported_at=None):
    """状态/详情每次覆盖；账号/机器/IP 用 COALESCE 合并（扩展与客户端各自补自己的字段）。"""
    if status not in ("ok", "warn", "bad"):
        raise ValueError("bad status")
    ts = now(); checked_at = checked_at or ts
    account = account or {}
    machine = machine or {}
    a_by = _cookie_clip(account.get("by"), 40)
    a_id = _cookie_clip(account.get("id"), 200)
    a_hash = _cookie_clip(account.get("id_hash"), 64)
    a_disp = _cookie_clip(account.get("display"), 200)
    m_host = _cookie_clip(machine.get("hostname"), 64)
    m_hash = _cookie_clip(machine.get("machine_hash"), 64)
    m_ip = _cookie_clip(machine_ip, 64)
    c_ip = _cookie_clip(client_public_ip, 64)
    src = _cookie_clip(source, 20)
    rep = _cookie_clip(reported_at, 40)
    cnt = None
    if cookie_count is not None:
        try:
            cnt = int(cookie_count)
        except (TypeError, ValueError):
            cnt = None
    with _db() as c:
        row = _one(c.execute(
            "SELECT id FROM cookie_status WHERE user_id=%s AND set_id=%s AND platform=%s"
            % ((_ph(),) * 3), (user_id, set_id, platform)))
        if row:
            c.execute(
                "UPDATE cookie_status SET board=%s,status=%s,detail=%s,checked_at=%s,"
                "account_by=COALESCE(%s,account_by),account_id=COALESCE(%s,account_id),"
                "account_id_hash=COALESCE(%s,account_id_hash),account_display=COALESCE(%s,account_display),"
                "cookie_count=COALESCE(%s,cookie_count),"
                "machine_hostname=COALESCE(%s,machine_hostname),machine_hash=COALESCE(%s,machine_hash),"
                "machine_ip=COALESCE(%s,machine_ip),client_public_ip=COALESCE(%s,client_public_ip),"
                "source=COALESCE(%s,source),reported_at=COALESCE(%s,reported_at) "
                "WHERE id=%s AND user_id=%s" % ((_ph(),) * 17),
                (board, status, detail, checked_at, a_by, a_id, a_hash, a_disp, cnt,
                 m_host, m_hash, m_ip, c_ip, src, rep, row["id"], user_id))
        else:
            c.execute(
                "INSERT INTO cookie_status(id,user_id,set_id,board,platform,status,detail,"
                "checked_at,created_at,account_by,account_id,account_id_hash,account_display,"
                "cookie_count,machine_hostname,machine_hash,machine_ip,client_public_ip,"
                "source,reported_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)"
                % ((_ph(),) * 20),
                (new_id(), user_id, set_id, board, platform, status, detail, checked_at, ts,
                 a_by, a_id, a_hash, a_disp, cnt, m_host, m_hash, m_ip, c_ip, src, rep))
'''
    replace_once(p, old_fn, new_fn, "accounts:set_cookie_status")
    print("OK accounts_store.py")


def patch_web(root):
    p = os.path.join(root, "web_server.py")
    with open(p, "r", encoding="utf-8") as f:
        s = f.read()
    if "/api/console/cookie-report" in s:
        print("SKIP web_server.py (already patched)")
        return
    backup(p)

    old_ext = '''            st = accounts_store.ensure_default_set(user["id"])
            accepted = 0
            for row in rows[:200]:
                if not isinstance(row, dict):
                    continue
                board = str(row.get("board") or "").strip()[:20]
                platform = str(row.get("platform") or "").strip()[:40]
                status = str(row.get("status") or "")
                if not board or not platform or status not in ("ok", "warn", "bad"):
                    continue
                accounts_store.set_cookie_status(
                    user["id"], st["id"], board, platform, status,
                    str(row.get("detail") or "").strip()[:300] or None,
                    str(row.get("checked_at") or "").strip()[:40] or None)
                accepted += 1
'''
    new_ext = '''            st = accounts_store.ensure_default_set(user["id"])
            accepted = 0
            _ip = auth.client_ip(self)
            _now_iso = datetime.now(timezone.utc).isoformat()
            for row in rows[:200]:
                if not isinstance(row, dict):
                    continue
                board = str(row.get("board") or "").strip()[:20]
                platform = str(row.get("platform") or "").strip()[:40]
                status = str(row.get("status") or "")
                if not board or not platform or status not in ("ok", "warn", "bad"):
                    continue
                detail = str(row.get("detail") or "").strip()[:300] or None
                cnt = row.get("cookie_count")
                try:
                    cnt = int(cnt) if cnt is not None else None
                except (TypeError, ValueError):
                    cnt = None
                if cnt is None and detail:
                    first = detail.split()[0] if detail.split() else ""
                    cnt = int(first) if first.isdigit() else None
                acct = row.get("account") if isinstance(row.get("account"), dict) else {}
                accounts_store.set_cookie_status(
                    user["id"], st["id"], board, platform, status, detail,
                    str(row.get("checked_at") or "").strip()[:40] or None,
                    account=acct, cookie_count=cnt, machine_ip=_ip,
                    source="extension", reported_at=_now_iso)
                accepted += 1
'''
    replace_once(p, old_ext, new_ext, "web:extension_cookie_status")

    old_overview = '''        if u.path == "/api/console/overview":
            s, user = self._require_user()
            if not s:
                return None
            qs = urllib.parse.parse_qs(u.query)
            return self.send_json(200, _console_overview(user["id"], (qs.get("set") or [""])[0]))
'''
    report_block = '''        if u.path == "/api/console/cookie-report":
            s, user = self._require_user()
            if not s:
                return None
            if not auth.allow("cookiereport:" + user["id"], 120, 60):
                return self.send_json(429, {"ok": False, "error": "请求太频繁，请稍后再试"})
            if not self._require_csrf(s):
                return None
            body = self._json(262144)
            if not body:
                return self.send_json(400, {"ok": False, "error": "bad json"})
            def _c(v, n):
                x = str(v or "").strip()
                return x[:n] or None
            mach = body.get("machine") if isinstance(body.get("machine"), dict) else {}
            host = _c(mach.get("hostname"), 64)
            if host and not re.match(r"^[A-Za-z0-9._-]{1,64}$", host):
                host = None
            hw = _c(mach.get("machine_hash"), 64)
            if hw and not re.match(r"^[0-9a-f]{16}$", hw):
                hw = None
            clip_ip = _c(mach.get("public_ip"), 64)
            if clip_ip:
                import ipaddress
                try:
                    ipaddress.ip_address(clip_ip)
                except Exception:
                    clip_ip = None
            ip = auth.client_ip(self)
            rows = body.get("cookies") if isinstance(body.get("cookies"), list) else []
            st = accounts_store.ensure_default_set(user["id"])
            set_id = st["id"]
            stored = 0
            now_iso = datetime.now(timezone.utc).isoformat()
            for row in rows[:200]:
                if not isinstance(row, dict):
                    continue
                board = _c(row.get("board"), 20)
                platform = _c(row.get("platform"), 40)
                if not board or not platform:
                    continue
                cnt = row.get("cookie_count")
                try:
                    cnt = int(cnt) if cnt is not None else None
                except (TypeError, ValueError):
                    cnt = None
                acct = row.get("account") if isinstance(row.get("account"), dict) else {}
                if acct:
                    acct = {"by": _c(acct.get("by"), 40), "id": _c(acct.get("id"), 200),
                            "id_hash": _c(acct.get("id_hash"), 64),
                            "display": _c(acct.get("display"), 200)}
                status = "ok" if (cnt or 0) > 0 else "bad"
                detail = ("%d cookies" % cnt) if cnt is not None else None
                accounts_store.set_cookie_status(
                    user["id"], set_id, board, platform, status, detail, now_iso,
                    account=acct, cookie_count=cnt,
                    machine={"hostname": host, "machine_hash": hw},
                    machine_ip=ip, client_public_ip=clip_ip,
                    source="client", reported_at=now_iso)
                stored += 1
            return self.send_json(200, {"ok": True, "stored": stored, "set_id": set_id, "machine_ip": ip})
'''
    # 必须插在 do_POST 的 console 写接口旁（/api/console/overview 是 GET，放那里会 404）
    old_acc = '''        if u.path == "/api/console/accounts":
            s, user = self._require_user()
            if not s:
                return None
'''
    replace_once(p, old_acc, report_block + '\n' + old_acc, "web:console_cookie_report")
    print("OK web_server.py")


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: patch_cookie_console.py <root>")
    root = sys.argv[1]
    patch_accounts(root)
    patch_web(root)
    # compile check
    import py_compile
    for name in ("accounts_store.py", "web_server.py"):
        py_compile.compile(os.path.join(root, name), doraise=True)
    print("COMPILE_OK")


if __name__ == "__main__":
    main()
