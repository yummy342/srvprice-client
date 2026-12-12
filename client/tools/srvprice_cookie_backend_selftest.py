#!/usr/bin/env python3
"""Backend self-test for cookie_status migration/merge (run on the srvprice host).

Usage: ACCOUNTS_DB=/tmp/cookie-selftest.db python3 srvprice_cookie_backend_selftest.py <srvprice_root>
Uses SQLite; never touches DATABASE_URL prod.

Checks:
- fresh init gets v9 and client_account_id column
- client -> extension -> client(preserve_status) merge semantics
- SQLite partial-migration re-run is tolerated
"""
import os
import sys
import tempfile

root = sys.argv[1] if len(sys.argv) > 1 else "/opt/srvprice"
os.environ.pop("DATABASE_URL", None)
if not os.environ.get("ACCOUNTS_DB"):
    os.environ["ACCOUNTS_DB"] = tempfile.mktemp(prefix="cookie-selftest-", suffix=".db")
sys.path.insert(0, root)
import accounts_store as a  # noqa: E402


def row():
    with a._db() as c:
        return a._one(c.execute(
            "SELECT * FROM cookie_status WHERE user_id=? AND set_id=? AND platform=?",
            ("u1", "s1", "百炼")))


def version():
    with a._db() as c:
        r = a._one(c.execute("SELECT value FROM schema_meta WHERE key=?", ("version",)))
        return int(r["value"]) if r else 0


a.init()
assert version() == 9, version()
with a._db() as c:
    cols = [x[1] for x in c.execute("PRAGMA table_info(cookie_status)").fetchall()]
assert "client_account_id" in cols and "machine_hash" in cols, cols

a.set_cookie_status("u1", "s1", "大模型", "百炼", "ok", "42 cookies",
                    account={"by": "aliyun_pk", "id": "119", "display": "***"},
                    cookie_count=42,
                    machine={"hostname": "H", "machine_hash": "0123456789abcdef"},
                    machine_ip="1.2.3.4", source="client", reported_at="t1",
                    client_account_id="aliyun_119", preserve_status=False)
a.set_cookie_status("u1", "s1", "大模型", "百炼", "warn", "99 cookies",
                    cookie_count=99, machine_ip="5.6.7.8", source="extension", reported_at="t2")
r = row()
assert r["status"] == "warn" and r["detail"] == "99 cookies", dict(r)
assert r["machine_hash"] == "0123456789abcdef" and r["account_id"] == "119", dict(r)
assert r["machine_ip"] == "5.6.7.8" and int(r["cookie_count"]) == 99, dict(r)

a.set_cookie_status("u1", "s1", "大模型", "百炼", "ok", "50 cookies",
                    account={"by": "aliyun_pk", "id": "119"},
                    cookie_count=50,
                    machine={"hostname": "H", "machine_hash": "fedcba9876543210"},
                    machine_ip="9.9.9.9", source="client", reported_at="t3",
                    client_account_id="aliyun_119", preserve_status=True)
r = row()
assert r["status"] == "warn", "client must not overwrite extension status"
assert r["detail"] == "99 cookies", dict(r)
assert int(r["cookie_count"]) == 50, dict(r)
assert r["machine_hash"] == "fedcba9876543210", dict(r)
assert r["machine_ip"] == "9.9.9.9" and r["client_account_id"] == "aliyun_119", dict(r)

# 模拟 SQLite 中途失败：版本回退到 7，再 init 应容忍 duplicate column
with a._db() as c:
    c.execute("UPDATE schema_meta SET value=? WHERE key=?", ("7", "version"))
a.init()
assert version() == 9, version()
print("COOKIE_BACKEND_SELFTEST_OK")
