# 列出 Samba 主機上的分享資料夾(cng6 檔案 App「連線網路磁碟」用, 需要 python3-smbc)
# stdin: {"host", "user", "password", "domain"} → stdout: {"shares": [...]} 或 {"error": "..."}
import json
import sys

try:
    import smbc
except ImportError:
    print(json.dumps({"error": "沒有安裝 python3-smbc, 請直接輸入分享名稱"}))
    sys.exit(0)

req = json.load(sys.stdin)


def auth(server, share, workgroup, username, password):
    return (req.get("domain") or workgroup, req.get("user") or "guest", req.get("password") or "")


try:
    ctx = smbc.Context(auth_fn=auth)
    ctx.timeout = 15000
    if not req.get("user"):
        ctx.optionNoAutoAnonymousLogin = False
    entries = ctx.opendir("smb://%s/" % req["host"]).getdents()
    shares = sorted(e.name for e in entries if e.smbc_type == smbc.FILE_SHARE and not e.name.endswith("$"))
    print(json.dumps({"shares": shares}, ensure_ascii=False))
except smbc.PermissionError:
    print(json.dumps({"error": "帳號或密碼不對"}, ensure_ascii=False))
except smbc.NoEntryError:
    print(json.dumps({"error": "找不到這個主機"}, ensure_ascii=False))
except smbc.ConnectionRefusedError:
    print(json.dumps({"error": "主機沒有開檔案分享(Samba)"}, ensure_ascii=False))
except smbc.TimedOutError:
    print(json.dumps({"error": "主機沒有回應"}, ensure_ascii=False))
except Exception as e:  # noqa: BLE001
    print(json.dumps({"error": "無法列出分享: %s" % e}, ensure_ascii=False))
