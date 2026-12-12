#!/usr/bin/env python3
"""v2 hardening for cookie metadata on srvprice (staging/prod).

Fixes:
- client reports must not overwrite existing status/detail (preserve_status)
- client_account_id column (migration v9) + stored/shown
- SQLite migration re-run tolerance (duplicate column)
- concurrent upsert race: retry as UPDATE on unique violation
- cookie_count overflow/range clamp
- trusted X-Real-IP only from local reverse proxy
- shared row normalization helpers in web_server

Usage: python3 patch_cookie_console_v2.py <root>
"""
import os
import shutil
import sys
import time

TS = time.strftime("%Y%m%d%H%M%S")
MARK = "client_account_id"

NEW_ACCOUNTS_FUNC = '''def _cookie_clip(v, n):
    if v is None:
        return None
    s = str(v).strip()
    return s[:n] if s else None


def set_cookie_status(user_id, set_id, board, platform, status, detail=None,
                      checked_at=None, *, account=None, cookie_count=None,
                      machine=None, machine_ip=None, client_public_ip=None,
                      source=None, reported_at=None, client_account_id=None,
                      preserve_status=False):
    """status/detail overwrite unless preserve_status; identity/machine fields merge via COALESCE."""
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
    caid = _cookie_clip(client_account_id, 64)
    cnt = None
    if cookie_count is not None:
        try:
            cnt = max(0, min(int(cookie_count), 100000000))
        except (TypeError, ValueError, OverflowError):
            cnt = None
    with _db() as c:
        row = _one(c.execute(
            "SELECT id FROM cookie_status WHERE user_id=%s AND set_id=%s AND platform=%s"
            % ((_ph(),) * 3), (user_id, set_id, platform)))

        def do_update(rid):
            if preserve_status:
                c.execute(
                    "UPDATE cookie_status SET board=%s,"
                    "account_by=COALESCE(%s,account_by),account_id=COALESCE(%s,account_id),"
                    "account_id_hash=COALESCE(%s,account_id_hash),account_display=COALESCE(%s,account_display),"
                    "cookie_count=COALESCE(%s,cookie_count),"
                    "machine_hostname=COALESCE(%s,machine_hostname),machine_hash=COALESCE(%s,machine_hash),"
                    "machine_ip=COALESCE(%s,machine_ip),client_public_ip=COALESCE(%s,client_public_ip),"
                    "source=COALESCE(%s,source),reported_at=COALESCE(%s,reported_at),"
                    "client_account_id=COALESCE(%s,client_account_id) "
                    "WHERE id=%s AND user_id=%s" % ((_ph(),) * 15),
                    (board, a_by, a_id, a_hash, a_disp, cnt, m_host, m_hash, m_ip, c_ip,
                     src, rep, caid, rid, user_id))
            else:
                c.execute(
                    "UPDATE cookie_status SET board=%s,status=%s,detail=%s,checked_at=%s,"
                    "account_by=COALESCE(%s,account_by),account_id=COALESCE(%s,account_id),"
                    "account_id_hash=COALESCE(%s,account_id_hash),account_display=COALESCE(%s,account_display),"
                    "cookie_count=COALESCE(%s,cookie_count),"
                    "machine_hostname=COALESCE(%s,machine_hostname),machine_hash=COALESCE(%s,machine_hash),"
                    "machine_ip=COALESCE(%s,machine_ip),client_public_ip=COALESCE(%s,client_public_ip),"
                    "source=COALESCE(%s,source),reported_at=COALESCE(%s,reported_at),"
                    "client_account_id=COALESCE(%s,client_account_id) "
                    "WHERE id=%s AND user_id=%s" % ((_ph(),) * 18),
                    (board, status, detail, checked_at, a_by, a_id, a_hash, a_disp, cnt,
                     m_host, m_hash, m_ip, c_ip, src, rep, caid, rid, user_id))

        if row:
            do_update(row["id"])
        else:
            try:
                c.execute(
                    "INSERT INTO cookie_status(id,user_id,set_id,board,platform,status,detail,"
                    "checked_at,created_at,account_by,account_id,account_id_hash,account_display,"
                    "cookie_count,machine_hostname,machine_hash,machine_ip,client_public_ip,"
                    "source,reported_at,client_account_id)"
                    " VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)"
                    % ((_ph(),) * 21),
                    (new_id(), user_id, set_id, board, platform, status, detail, checked_at, ts,
                     a_by, a_id, a_hash, a_disp, cnt, m_host, m_hash, m_ip, c_ip, src, rep, caid))
            except Exception as e:
                msg = str(e).lower()
                if "duplicate" not in msg and "unique" not in msg:
                    raise
                row2 = _one(c.execute(
                    "SELECT id FROM cookie_status WHERE user_id=%s AND set_id=%s AND platform=%s"
                    % ((_ph(),) * 3), (user_id, set_id, platform)))
                if not row2:
                    raise
                do_update(row2["id"])


'''

HELPERS = '''def _ck_clip(v, n):
    x = str(v or "").strip()
    return x[:n] or None


def _ck_int(v):
    try:
        n = int(v) if v is not None else None
    except (TypeError, ValueError, OverflowError):
        n = None
    if n is not None:
        n = max(0, min(n, 100000000))
    return n


def _ck_account(v):
    if not isinstance(v, dict):
        return {}
    return {"by": _ck_clip(v.get("by"), 40), "id": _ck_clip(v.get("id"), 200),
            "id_hash": _ck_clip(v.get("id_hash"), 64), "display": _ck_clip(v.get("display"), 200)}


'''

EXT_BLOCK = '''            st = accounts_store.ensure_default_set(user["id"])
            accepted = 0
            _ip = auth.trusted_client_ip(self)
            _now_iso = datetime.now(timezone.utc).isoformat()
            for row in rows[:200]:
                if not isinstance(row, dict):
                    continue
                board = _ck_clip(row.get("board"), 20)
                platform = _ck_clip(row.get("platform"), 40)
                status = str(row.get("status") or "")
                if not board or not platform or status not in ("ok", "warn", "bad"):
                    continue
                detail = _ck_clip(row.get("detail"), 300)
                cnt = _ck_int(row.get("cookie_count"))
                if cnt is None and detail:
                    first = detail.split()[0] if detail.split() else ""
                    cnt = int(first) if first.isdigit() else None
                accounts_store.set_cookie_status(
                    user["id"], st["id"], board, platform, status, detail,
                    _ck_clip(row.get("checked_at"), 40) or _now_iso,
                    account=_ck_account(row.get("account")), cookie_count=cnt,
                    machine_ip=_ip, source="extension", reported_at=_now_iso)
                accepted += 1
'''

CLIENT_BLOCK = '''        if u.path == "/api/console/cookie-report":
            s, user = self._require_user()
            if not s:
                return None
            if not auth.allow("cookiereport:" + user["id"], 120, 60):
                return self.send_json(429, {"ok": False, "error": "请求太频繁，请稍后再试"})
            if not self._require_csrf(s):
                return None
            body = self._json(262144)
            if not isinstance(body, dict):
                return self.send_json(400, {"ok": False, "error": "bad json"})
            mach = body.get("machine") if isinstance(body.get("machine"), dict) else {}
            host = _ck_clip(mach.get("hostname"), 64)
            if host and not re.match(r"^[A-Za-z0-9._-]{1,64}$", host):
                host = None
            hw = _ck_clip(mach.get("machine_hash"), 64)
            if hw and not re.match(r"^[0-9a-f]{16}$", hw):
                hw = None
            clip_ip = _ck_clip(mach.get("public_ip"), 64)
            if clip_ip:
                import ipaddress
                try:
                    ipaddress.ip_address(clip_ip)
                except Exception:
                    clip_ip = None
            client = body.get("client") if isinstance(body.get("client"), dict) else {}
            client_account = _ck_clip(client.get("account_id"), 64)
            ip = auth.trusted_client_ip(self)
            rows = body.get("cookies") if isinstance(body.get("cookies"), list) else []
            st = accounts_store.ensure_default_set(user["id"])
            set_id = st["id"]
            stored = 0
            now_iso = datetime.now(timezone.utc).isoformat()
            for row in rows[:200]:
                if not isinstance(row, dict):
                    continue
                board = _ck_clip(row.get("board"), 20)
                platform = _ck_clip(row.get("platform"), 40)
                if not board or not platform:
                    continue
                cnt = _ck_int(row.get("cookie_count"))
                acct = _ck_account(row.get("account"))
                status = "ok" if (cnt or 0) > 0 else "bad"
                detail = ("%d cookies" % cnt) if cnt is not None else None
                accounts_store.set_cookie_status(
                    user["id"], set_id, board, platform, status, detail, now_iso,
                    account=acct, cookie_count=cnt,
                    machine={"hostname": host, "machine_hash": hw},
                    machine_ip=ip, client_public_ip=clip_ip,
                    source="client", reported_at=now_iso,
                    client_account_id=client_account, preserve_status=True)
                stored += 1
            return self.send_json(200, {"ok": True, "stored": stored, "set_id": set_id, "machine_ip": ip})
'''

TRUSTED_IP = '''_TRUSTED_PROXY = ("127.0.0.1", "::1")


def trusted_client_ip(handler):
    """Only trust X-Real-IP from the local reverse proxy; otherwise use the peer address."""
    peer = (handler.client_address or ("?",))[0]
    xri = (handler.headers.get("X-Real-IP") or "").strip()
    if peer in _TRUSTED_PROXY and xri:
        return xri
    return peer


'''


def backup(path):
    bak = path + ".bak-cookieinfo2-" + TS
    shutil.copy2(path, bak)
    return bak


def patch_accounts(root):
    p = os.path.join(root, "accounts_store.py")
    s = open(p, encoding="utf-8").read()
    if MARK in s and "preserve_status" in s:
        print("SKIP accounts_store.py v2")
        return
    backup(p)
    # v9 column
    marker = '"ALTER TABLE cookie_status ADD COLUMN %sreported_at TEXT" % _PGIF\n                     ])]'
    if marker not in s:
        raise SystemExit("ANCHOR_FAIL v8_end")
    s = s.replace(marker, '"ALTER TABLE cookie_status ADD COLUMN %sreported_at TEXT" % _PGIF\n'
                          '                     ]),\n'
                          '                     # v9: 客户端包账号（展示用；行键仍是 user/set/platform）\n'
                          '                     (9, ["ALTER TABLE cookie_status ADD COLUMN %sclient_account_id TEXT" % _PGIF])]', 1)
    # SQLite re-run tolerance
    old_loop = '''            for sql in statements:
                c.execute(sql)
'''
    new_loop = '''            for sql in statements:
                try:
                    c.execute(sql)
                except Exception as _e:
                    if is_pg() or "duplicate column" not in str(_e).lower():
                        raise
'''
    if old_loop not in s:
        raise SystemExit("ANCHOR_FAIL init_loop")
    s = s.replace(old_loop, new_loop, 1)
    # replace cookie funcs block
    i = s.find("def _cookie_clip(")
    j = s.find("def list_cookies(", i)
    if i < 0 or j < 0:
        raise SystemExit("ANCHOR_FAIL cookie_funcs")
    s = s[:i] + NEW_ACCOUNTS_FUNC + s[j:]
    open(p, "w", encoding="utf-8").write(s)
    print("PATCHED accounts_store.py v2")


def patch_auth(root):
    p = os.path.join(root, "auth.py")
    s = open(p, encoding="utf-8").read()
    if "trusted_client_ip" in s:
        print("SKIP auth.py v2")
        return
    backup(p)
    i = s.find("def client_ip(handler):")
    if i < 0:
        raise SystemExit("ANCHOR_FAIL client_ip")
    j = s.find("\ndef ", i + 10)
    if j < 0:
        raise SystemExit("ANCHOR_FAIL client_ip_end")
    s = s[:j + 1] + TRUSTED_IP + s[j + 1:]
    open(p, "w", encoding="utf-8").write(s)
    print("PATCHED auth.py trusted_client_ip")


def patch_web(root):
    p = os.path.join(root, "web_server.py")
    s = open(p, encoding="utf-8").read()
    if "trusted_client_ip" in s and "preserve_status=True" in s:
        print("SKIP web_server.py v2")
        return
    backup(p)
    if "def _ck_clip(" not in s:
        anchor = "import vault\n"
        if anchor not in s:
            raise SystemExit("ANCHOR_FAIL import vault")
        s = s.replace(anchor, anchor + "\n\n" + HELPERS, 1)
    # extension block
    start = '            st = accounts_store.ensure_default_set(user["id"])\n            accepted = 0\n'
    i = s.find(start)
    if i < 0:
        raise SystemExit("ANCHOR_FAIL ext_start")
    end_marker = "                accepted += 1\n"
    j = s.find(end_marker, i)
    if j < 0:
        raise SystemExit("ANCHOR_FAIL ext_end")
    j += len(end_marker)
    s = s[:i] + EXT_BLOCK + s[j:]
    # client route block
    cstart = '        if u.path == "/api/console/cookie-report":\n'
    i = s.find(cstart)
    if i < 0:
        raise SystemExit("ANCHOR_FAIL report_start")
    end = '            return self.send_json(200, {"ok": True, "stored": stored, "set_id": set_id, "machine_ip": ip})\n'
    j = s.find(end, i)
    if j < 0:
        raise SystemExit("ANCHOR_FAIL report_end")
    j += len(end)
    s = s[:i] + CLIENT_BLOCK + s[j:]
    open(p, "w", encoding="utf-8").write(s)
    print("PATCHED web_server.py v2")


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: patch_cookie_console_v2.py <root>")
    root = sys.argv[1]
    patch_accounts(root)
    patch_auth(root)
    patch_web(root)
    import py_compile
    for name in ("accounts_store.py", "auth.py", "web_server.py"):
        py_compile.compile(os.path.join(root, name), doraise=True)
    print("COMPILE_OK")


if __name__ == "__main__":
    main()
