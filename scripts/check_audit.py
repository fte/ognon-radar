"""Apply the CI severity policy to pip-audit JSON using OSV GitHub advisories."""
import json
import sys
from urllib.request import urlopen
from urllib.parse import quote


def severity(vuln):
    ids = [vuln["id"], *vuln.get("aliases", [])]
    advisory = next((key for key in ids if key.startswith("GHSA-")), None)
    if not advisory:
        return "UNKNOWN"
    url = "https://api.osv.dev/v1/vulns/" + quote(advisory, safe="")
    try:
        with urlopen(url, timeout=15) as response:
            record = json.load(response)
        return record["database_specific"]["severity"].upper()
    except (OSError, ValueError, KeyError) as exc:
        print(f"OSV lookup failed for {advisory}: {exc}", file=sys.stderr)
        return "UNKNOWN"


def check(report, status):
    packages = report["dependencies"]
    if not packages or any("skip_reason" in pkg for pkg in packages):
        sys.exit("Incomplete pip-audit report")
    findings = [(pkg, v) for pkg in packages for v in pkg["vulns"]]
    if status != int(bool(findings)):
        sys.exit(f"Unexpected pip-audit exit code: {status}")
    print(f"## pip-audit — {len(findings)} findings")
    blocked = False
    for pkg, vuln in findings:
        level = severity(vuln)
        block = level not in {"LOW", "MODERATE"}
        blocked |= block
        fix = ", ".join(vuln["fix_versions"]) or "unavailable"
        message = f"{pkg['name']} {pkg['version']} — {vuln['id']} ({level}), fix: {fix}"
        print(f"- {message}")
        print(f"::{'error' if block else 'warning'}::{message}", file=sys.stderr)
    return int(blocked)


if __name__ == "__main__":
    with open(sys.argv[1]) as source:
        sys.exit(check(json.load(source), int(sys.argv[2])))
