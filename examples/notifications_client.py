"""Read Tradetron notifications collected by the local Tradetron dashboard.

Copy this file into another repo. It needs only the Python standard library, and the
dashboard running on this PC (bat-launcher.hta → Start dashboard, or `npm start`).

    python notifications_client.py --accounts
    python notifications_client.py --deployment 1000000102 --since 7d
    python notifications_client.py --account AcmeCC16b --since 2026-12-01 --csv
    python notifications_client.py --deployment 1000000102 --since 30d --csv --out "my strategy.csv"

From code:

    from notifications_client import DashboardClient
    client = DashboardClient()
    rows = client.notifications(deployment="1000000102", since="7d", order="asc")

When accounts.json gives accounts a "username" (sign-in on), pass your dashboard username; the
password comes from the TT_DASH_PASSWORD environment variable, or is asked for (not shown):

    python notifications_client.py --user alex --accounts
    client = DashboardClient(username="alex", password=os.environ["TT_DASH_PASSWORD"])
"""

from __future__ import annotations

import argparse
import base64
import getpass
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "http://localhost:4300"


class DashboardError(RuntimeError):
    pass


class DashboardClient:
    def __init__(self, base_url: str = DEFAULT_URL, timeout: float = 60,
                 username: str | None = None, password: str | None = None):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        # sign-in on: your dashboard username and password, sent with each call (HTTP Basic)
        self._headers = {}
        if username:
            token = base64.b64encode(f"{username}:{password or ''}".encode()).decode()
            self._headers["Authorization"] = f"Basic {token}"

    def _get(self, path: str, params: dict | None = None) -> bytes:
        query = urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v not in (None, "")})
        url = f"{self.base_url}{path}{'?' + query if query else ''}"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=self._headers), timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            try:
                message = json.loads(err.read()).get("error", str(err))
            except ValueError:
                message = str(err)
            raise DashboardError(message) from None
        except urllib.error.URLError as err:
            raise DashboardError(f"Can't reach the dashboard at {self.base_url} ({err.reason}). Is it running?") from None

    def accounts(self) -> list[dict]:
        """Accounts with their deployments (ids, names, market)."""
        return json.loads(self._get("/api/accounts"))["data"]["accounts"]

    def query(self, **params) -> dict:
        """The full JSON answer: notifications plus total, facets, default_filename, collection status."""
        params["format"] = "json"
        return json.loads(self._get("/api/notifications", params))["data"]

    def notifications(self, **params) -> list[dict]:
        """Notification records. Parameters as in the README: account, deployment, strategy, since,
        until, hours, market, module, category, sub_category, kind, churn, q, order, limit, offset, refresh."""
        return self.query(**params)["notifications"]

    def export_all(self, fmt: str = "csv", **filters) -> dict:
        """Ask the dashboard to save one file per strategy under its exports folder.
        Returns {"folder": ..., "files": [{"file", "account", "strategy", "rows"}], "total": ...}."""
        return self._post("/api/notifications/export-all",
                          {"filters": {k: v for k, v in filters.items() if v not in (None, "")}, "format": fmt})

    def import_log(self, deployment: str, data: str) -> dict:
        """Import a log copied from tradetron.tech (the notifications request's Response, as text)
        for one deployment id or exact strategy name. Returns counts: received, added, already_saved, ..."""
        return self._post("/api/notifications/import", {"deployment": deployment, "data": data})

    def _post(self, path: str, payload: dict) -> dict:
        req = urllib.request.Request(f"{self.base_url}{path}", data=json.dumps(payload).encode(),
                                     headers={"Content-Type": "application/json", **self._headers}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read())["data"]
        except urllib.error.HTTPError as err:
            raise DashboardError(json.loads(err.read()).get("error", str(err))) from None
        except urllib.error.URLError as err:
            raise DashboardError(f"Can't reach the dashboard at {self.base_url} ({err.reason}). Is it running?") from None

    def csv(self, **params) -> bytes:
        params["format"] = "csv"
        return self._get("/api/notifications", params)


def main() -> int:
    ap = argparse.ArgumentParser(description="Read notifications from the local Tradetron dashboard.")
    ap.add_argument("--url", default=DEFAULT_URL, help=f"dashboard address (default {DEFAULT_URL})")
    ap.add_argument("--user", help="your dashboard username, when sign-in is on (password: TT_DASH_PASSWORD, or asked)")
    ap.add_argument("--accounts", action="store_true", help="list accounts and deployment ids, then stop")
    ap.add_argument("--account", help="account id or name")
    ap.add_argument("--deployment", help="deployment id or exact strategy name")
    ap.add_argument("--strategy", help="part of a strategy name")
    ap.add_argument("--since", help="e.g. 7d, 6h, today, 2026-12-01, 2026-12-10T09:15:00+05:30")
    ap.add_argument("--until")
    ap.add_argument("--market", choices=["IN", "US"])
    ap.add_argument("--type", dest="sub_category", help='e.g. "Status Change" or "Repair Once"')
    ap.add_argument("--kind", help="status, signal, order, repair or other; comma-separate several")
    ap.add_argument("--q", help="text in the message")
    ap.add_argument("--refresh", action="store_true", help="ask Tradetron for new notifications first")
    ap.add_argument("--export-all", action="store_true", help="save one file per strategy in the dashboard's exports folder")
    ap.add_argument("--csv", action="store_true", help="save a CSV file named Account_Strategy_from_to")
    ap.add_argument("--out", help="file name for --csv (default: Account_Strategy_from_to.csv)")
    ap.add_argument("--import", dest="import_file", metavar="FILE",
                    help="import a log saved from tradetron.tech for --deployment (a .json file)")
    args = ap.parse_args()

    password = None
    if args.user:
        password = os.environ.get("TT_DASH_PASSWORD") or getpass.getpass(f"Dashboard password for {args.user}: ")
    client = DashboardClient(args.url, username=args.user, password=password)
    try:
        if args.accounts:
            for a in client.accounts():
                print(f"{a['id']}  {a['name']}  [{a.get('market') or '-'}]")
                for d in a["deployments"]:
                    print(f"    {d['id']}  {d['name']}  ({d['market'] or '?'}, {d['status']})")
            return 0

        if args.import_file:
            if not args.deployment:
                ap.error("--import needs --deployment (the strategy the log belongs to)")
            with open(args.import_file, encoding="utf-8") as f:
                out = client.import_log(args.deployment, f.read())
            types = ", ".join(f"{n} {t}" for t, n in sorted(out["added_by_type"].items(), key=lambda x: -x[1]))
            print(f"Added {out['added']} lines to {out['deployment_name']} ({out['account_name']})"
                  f"{': ' + types if types else ''}. Already saved: {out['already_saved']}.")
            return 0

        params = {
            "account": args.account,
            "deployment": args.deployment,
            "strategy": args.strategy,
            "since": args.since,
            "until": args.until,
            "market": args.market,
            "sub_category": args.sub_category,
            "kind": args.kind,
            "q": args.q,
            "order": "asc",
            "refresh": 1 if args.refresh else None,
        }
        if args.export_all:
            out = client.export_all("csv", **{k: v for k, v in params.items() if k not in ("deployment", "strategy", "order")})
            if not out["files"]:
                print("Nothing to export for these filters.")
            for f in out["files"]:
                print(f"{f['rows']:>6}  {f['file']}")
            if out["folder"]:
                print(f"\nSaved {len(out['files'])} files to {out['folder']}")
            return 0

        if args.csv:
            name = args.out or f"{client.query(**params, limit=1)['default_filename']}.csv"
            with open(name, "wb") as f:
                f.write(client.csv(**params))
            print(f"Saved {name}")
            return 0

        data = client.query(**params)
        for r in data["notifications"]:
            print(f"{r['at_local']}  {r['account_name']:<14}  {(r['deployment_name'] or r['deployment_id'])}  "
                  f"[{r['sub_category']}]  {r['message']}")
        print(f"\n{data['count']} of {data['total']} notifications", file=sys.stderr)
        return 0
    except DashboardError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
