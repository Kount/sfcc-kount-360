#!/usr/bin/env python3
"""npm install through the Equifax Nexus mirror, pinning around quarantined packages.

usage: npm-install-nexus.py <project dir> [--max-rounds N]

On the Equifax network registry.npmjs.org is blocked. The Nexus mirror works, but its
firewall answers "403 ... Requested item is quarantined" for some versions (usually very
recent patch releases). npm stops at the first one. This script runs `npm install`, and each
time it fails on a quarantined tarball it pins that package to the next older version that
is not quarantined, then tries again.

How the pin is written (learned the hard way, see AGENTS.md "Building SFRA client assets"):
  - a direct dependency: its version in package.json is changed. An override on a direct
    dependency fails with EOVERRIDE.
  - a transitive package: an "overrides" entry keyed by a RANGE ("qs@>=6.0.0"). A key with
    an exact version ("qs@6.17.2") is ignored by npm and the same file fails forever.
  - package-lock.json is removed first, because the lockfile pins the quarantined versions.

The project's package.json is modified. Run it on a scratch copy, never on a repo checkout.
Exit code 0 when the install succeeded.
"""
import json
import os
import re
import subprocess
import sys

REGISTRY = os.environ.get("NPM_REGISTRY", "https://nrm.us.equifax.com/repository/efxnpm/")
QUARANTINE = re.compile(
    r"GET \S+/repository/efxnpm/((?:@[^/]+/)?[^/]+)/-/[^ ]*?-(\d[^ ]*?)\.tgz.*quarantined")


def vkey(version):
    return [int(x) if x.isdigit() else 0 for x in re.split(r"[.\-]", version)]


def run(cmd, cwd):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def pick_replacement(project, pkg, bad_version, bad):
    """Newest stable version in the same major that is older than bad_version and not known bad.
    If none exists (cli-table), the newest stable one in the same major that is not known bad."""
    res = run(["npm", "view", pkg, "versions", "--json", "--registry=" + REGISTRY], project)
    versions = json.loads(res.stdout or "[]")
    if isinstance(versions, str):
        versions = [versions]
    major = bad_version.split(".")[0]
    stable = [v for v in versions if v.split(".")[0] == major and "-" not in v and v not in bad[pkg]]
    older = sorted([v for v in stable if vkey(v) < vkey(bad_version)], key=vkey)
    if older:
        return older[-1]
    newer = sorted(stable, key=vkey)
    return newer[-1] if newer else None


def pin(project, pkg, major, version):
    path = os.path.join(project, "package.json")
    with open(path) as handle:
        data = json.load(handle)
    direct = [s for s in ("dependencies", "devDependencies", "optionalDependencies") if pkg in data.get(s, {})]
    if direct:
        for section in direct:
            data[section][pkg] = version
    else:
        data.setdefault("overrides", {})["%s@>=%s.0.0" % (pkg, major)] = version
    with open(path, "w") as handle:
        json.dump(data, handle, indent=2)


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    project = args[0]
    max_rounds = int(args[args.index("--max-rounds") + 1]) if "--max-rounds" in args else 80
    lock = os.path.join(project, "package-lock.json")
    if os.path.exists(lock):
        os.remove(lock)
    bad = {}
    for round_no in range(max_rounds):
        res = run(["npm", "install", "--registry=" + REGISTRY, "--no-audit", "--no-fund",
                   "--ignore-scripts"], project)
        out = res.stdout + res.stderr
        if res.returncode == 0:
            log("npm install ok after %d pin(s)" % round_no)
            return 0
        match = QUARANTINE.search(out)
        if not match:
            log("npm install failed for a reason other than quarantine:")
            log(out[-1500:])
            return 1
        pkg, version = match.group(1), match.group(2)
        bad.setdefault(pkg, set()).add(version)
        replacement = pick_replacement(project, pkg, version, bad)
        if not replacement:
            log("no usable version of %s (quarantined: %s)" % (pkg, version))
            return 1
        pin(project, pkg, version.split(".")[0], replacement)
        log("pinned %s %s -> %s" % (pkg, version, replacement))
    log("gave up after %d rounds" % max_rounds)
    return 1


if __name__ == "__main__":
    sys.exit(main())
