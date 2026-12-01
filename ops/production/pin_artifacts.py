#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243): proposes the pinned artefact manifest of the production host image from the vendors' own
published sources. Read-only; it creates no cloud resource and changes no repository file unless --out names one.

  pin_artifacts.py --snapshot 20261201T000000Z [--out FILE] [--work DIR]

It runs on a machine WITH internet access (the build substrate has none). For every artefact it
  1. discovers the exact version from the vendor's official index (never "latest" in the pinned URL);
  2. downloads the versioned file over https;
  3. computes the SHA-256, and cross-checks it against the vendor-published checksum where the vendor publishes one
     (Node.js SHASUMS256.txt, Docker Compose .sha256);
  4. prints a provenance table saying, per artefact, whether a vendor checksum confirmed the hash or the hash is a
     first-use measurement that a reviewer must repeat on a second machine (AWS CLI, CloudWatch agent, Docker static
     tarball publish no checksum file).
The offline package bundle is a list of individual .deb files from the Ubuntu snapshot service for ONE timestamp; each
file's SHA-256 comes from that snapshot's signed Packages index. The closure covers git; packages of priority
required or important and essential packages are assumed present in the base image. The builder installs the bundle
only when the base image lacks git, python3, curl or openssl, and the image verification proves the result.

The output is a proposal: a human reviews the table and the diff before it is committed.
"""
from __future__ import annotations

import argparse
import hashlib
import lzma
import re
import sys
import urllib.request
from pathlib import Path

NODE_DIST = "https://nodejs.org/dist"
NODE_MIN, NODE_MAX_EXCL = (24, 21), 25
DOCKER_INDEX = "https://download.docker.com/linux/static/stable/x86_64/"
COMPOSE_API = "https://api.github.com/repos/docker/compose/releases/latest"
CWA_NOTES = "https://s3.amazonaws.com/amazoncloudwatch-agent/info/latest/RELEASE_NOTES"
CWA_VERSION_FILE = "https://amazoncloudwatch-agent.s3.amazonaws.com/info/latest/CWAGENT_VERSION"
CACHE: Path | None = None
CWA_BASE = "https://amazoncloudwatch-agent.s3.amazonaws.com/ubuntu/amd64"
AWSCLI_CHANGELOG = "https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst"
AWSCLI_BASE = "https://awscli.amazonaws.com"
SNAPSHOT = "https://snapshot.ubuntu.com/ubuntu"
SUITES = ("noble", "noble-updates", "noble-security")
COMPONENTS = ("main", "universe")
WANTED_DEBS = ("git",)
ASSUMED_PRIORITIES = {"required", "important"}
HOSTS = {
    "nodejs.org", "download.docker.com", "github.com", "api.github.com", "objects.githubusercontent.com",
    "release-assets.githubusercontent.com", "raw.githubusercontent.com", "s3.amazonaws.com",
    "amazoncloudwatch-agent.s3.amazonaws.com", "awscli.amazonaws.com", "snapshot.ubuntu.com",
}


# --- pure parsers (unit-tested offline) ------------------------------------------------------------
def version_tuple(text: str) -> tuple[int, ...]:
    return tuple(int(p) for p in re.findall(r"\d+", text))


def parse_shasums(text: str) -> dict[str, str]:
    """`<sha256>  <file>` lines (Node.js SHASUMS256.txt, GNU sha256sum output)."""
    out = {}
    for line in text.splitlines():
        match = re.match(r"^([0-9a-f]{64})\s+\*?(\S+)$", line.strip())
        if match:
            out[match.group(2)] = match.group(1)
    return out


def pick_node(shasums: dict[str, str]) -> tuple[str, str]:
    """The highest Node.js linux-x64 tarball in a SHASUMS file: (version, sha256)."""
    found = []
    for name, sha in shasums.items():
        match = re.fullmatch(r"node-v(\d+\.\d+\.\d+)-linux-x64\.tar\.xz", name)
        if match:
            found.append((version_tuple(match.group(1)), match.group(1), sha))
    if not found:
        raise ValueError("no linux-x64 tarball in the Node.js checksums")
    _, version, sha = max(found)
    major, minor = version_tuple(version)[:2]
    if not (major == NODE_MIN[0] and (major, minor) >= NODE_MIN and major < NODE_MAX_EXCL):
        raise ValueError(f"Node.js {version} is outside >=24.21.0 <25")
    return version, sha


def pick_docker(index_html: str) -> str:
    versions = [m.group(1) for m in re.finditer(r'docker-(\d+\.\d+\.\d+)\.tgz"', index_html)]
    if not versions:
        raise ValueError("no Docker static release listed")
    return max(versions, key=version_tuple)


def pick_awscli(changelog: str) -> str:
    match = re.search(r"^(2\.\d+\.\d+)\s*$", changelog, re.MULTILINE)
    if not match:
        raise ValueError("no AWS CLI v2 version in the changelog")
    return match.group(1)


def cwa_candidates(version_file: str | None, notes: str | None) -> list[str]:
    """Candidate CloudWatch agent versions, most specific first: the vendor's own version file, then the release notes."""
    found = []
    if version_file:
        match = re.search(r"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.]*)", version_file)
        if match:
            found.append(match.group(1))
    if notes:
        try:
            found.append(pick_cwa(notes))
        except ValueError:
            pass
    return list(dict.fromkeys(found))


def pick_cwa(notes: str) -> str:
    match = re.search(r"Amazon CloudWatch Agent\s+([0-9][0-9A-Za-z.]+)", notes)
    if not match:
        raise ValueError("no CloudWatch agent version in the release notes")
    return match.group(1)


def parse_packages(text: str) -> dict[str, dict]:
    """Debian Packages stanzas -> name -> highest version record."""
    best: dict[str, dict] = {}
    for stanza in text.split("\n\n"):
        fields: dict[str, str] = {}
        key = None
        for line in stanza.splitlines():
            if line[:1] in " \t" and key:
                fields[key] += " " + line.strip()
            elif ":" in line:
                key, value = line.split(":", 1)
                fields[key] = value.strip()
        name = fields.get("Package")
        if not name or "Filename" not in fields or "SHA256" not in fields:
            continue
        if name not in best or deb_version_key(fields["Version"]) > deb_version_key(best[name]["Version"]):
            best[name] = fields
    return best


def deb_version_key(version: str) -> list:
    """A pragmatic ordering of Debian versions (epoch, then digit and non-digit runs)."""
    epoch, _, rest = version.partition(":") if ":" in version else ("0", "", version)
    parts = re.findall(r"\d+|[A-Za-z~+.-]+", rest)
    return [int(epoch)] + [(0, int(p)) if p.isdigit() else (1, p) for p in parts]


def dependency_names(depends: str) -> list[str]:
    """First alternative of each dependency, without version constraints or architecture qualifiers."""
    names = []
    for group in depends.split(","):
        first = group.split("|")[0].strip()
        name = re.sub(r"\s*\(.*?\)", "", first)
        name = name.split(":")[0].strip()
        if name:
            names.append(name)
    return names


def closure(packages: dict[str, dict], wanted: tuple[str, ...], assumed: set[str]) -> list[str]:
    """Packages to bundle: the wanted ones and their dependencies, except essential or assumed-present priorities."""
    order: list[str] = []
    seen: set[str] = set()
    stack = list(wanted)
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        seen.add(name)
        record = packages.get(name)
        if record is None:
            continue  # virtual package or provided by the base image
        if name not in wanted and (record.get("Essential") == "yes" or record.get("Priority") in assumed):
            continue
        order.append(name)
        stack.extend(dependency_names(record.get("Pre-Depends", "") + ("," if record.get("Pre-Depends") else "") + record.get("Depends", "")))
    return sorted(order)


def manifest_line(key: str, value: str) -> str:
    return f"{key}={value}"


def render_manifest(entries: list[dict], snapshot: str) -> str:
    header = [
        "# Pinned artefacts of the production host image. Proposed by ops/production/pin_artifacts.py and reviewed by a human.",
        "# The OPERATOR'S machine downloads each artefact over https and verifies its SHA-256 before anything is uploaded; the",
        "# builder has no internet path, so provision.sh verifies every uploaded file again. Nothing is fetched unpinned.",
        f"# Packages come from the Ubuntu snapshot service at {snapshot} (Ubuntu 24.04, amd64) with checksums from its Packages index.",
        "# Updating a pin is a reviewed change: version, URL and checksum come from the vendor's release.",
    ]
    lines = list(header)
    for entry in entries:
        lines.append(f"# {entry['note']}")
        for suffix in ("VERSION", "URL", "FILE", "SHA256"):
            lines.append(manifest_line(f"{entry['name']}_{suffix}", entry[suffix.lower()]))
    return "\n".join(lines) + "\n"


# --- network (not exercised by CI) -----------------------------------------------------------------
class FetchError(Exception):
    """A download failed (HTTP status or network). Carries the URL so the failure is actionable."""


def fetch(url: str, limit: int = 600 * 1024 * 1024) -> bytes:
    host = re.match(r"https://([^/]+)/", url)
    if not host or host.group(1) not in HOSTS:
        raise SystemExit(f"STOP: {url.split('/')[2] if '//' in url else url} is not an approved source host")
    cached = CACHE / hashlib.sha256(url.encode()).hexdigest() if CACHE else None
    if cached is not None and cached.is_file():
        return cached.read_bytes()
    request = urllib.request.Request(url, headers={"User-Agent": "divalhr-pin-artifacts/1"})
    try:
        with urllib.request.urlopen(request, timeout=120) as response:  # noqa: S310 - https only, host allow-listed
            data = response.read(limit + 1)
    except Exception as error:  # noqa: BLE001
        raise FetchError(f"{url} -> {getattr(error, 'code', type(error).__name__)}") from None
    if len(data) > limit:
        raise SystemExit("STOP: download larger than the safety limit")
    if cached is not None:
        cached.write_bytes(data)
    return data


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--snapshot", required=True, help="Ubuntu snapshot timestamp, for example 20261201T000000Z")
    parser.add_argument("--out", help="write the proposed manifest here")
    parser.add_argument("--work", default=".pin-artifacts-work", help="scratch directory for downloads (not committed)")
    args = parser.parse_args(argv)
    if not re.fullmatch(r"\d{8}T\d{6}Z", args.snapshot):
        raise SystemExit("STOP: --snapshot must look like 20261201T000000Z")
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    global CACHE
    CACHE = work
    entries: list[dict] = []
    provenance: list[tuple[str, str, str]] = []

    def add(name, note, version, url, file, sha, basis):
        entries.append({"name": name, "note": note, "version": version, "url": url, "file": file, "sha256": sha})
        provenance.append((name, version, basis))

    # Node.js: versioned directory checksums published by the Node.js project.
    latest = parse_shasums(fetch(f"{NODE_DIST}/latest-v24.x/SHASUMS256.txt").decode())
    version, _ = pick_node(latest)
    versioned = parse_shasums(fetch(f"{NODE_DIST}/v{version}/SHASUMS256.txt").decode())
    _, vendor_sha = pick_node({k: v for k, v in versioned.items() if k.startswith(f"node-v{version}-")})
    url = f"{NODE_DIST}/v{version}/node-v{version}-linux-x64.tar.xz"
    got = sha256_bytes(fetch(url))
    if got != vendor_sha:
        raise SystemExit("STOP: the Node.js download does not match the vendor checksum")
    add("NODE", f"Node.js {version} linux-x64 (vendor SHASUMS256.txt)", version, url, "node.tar.xz", got, "vendor checksum confirmed")

    # AWS CLI v2: versioned zip; AWS publishes only a detached signature, so the hash is a first-use measurement.
    cli = pick_awscli(fetch(AWSCLI_CHANGELOG).decode())
    url = f"{AWSCLI_BASE}/awscli-exe-linux-x86_64-{cli}.zip"
    add("AWSCLI", f"AWS CLI {cli} linux x86_64", cli, url, "awscli.zip", sha256_bytes(fetch(url)), "FIRST-USE: repeat on a second machine")

    # CloudWatch agent: versioned deb; first-use measurement.
    def optional(url):
        try:
            return fetch(url).decode()
        except FetchError:
            return None

    tried, deb, cwa, url = [], None, "", ""
    for cwa in cwa_candidates(optional(CWA_VERSION_FILE), optional(CWA_NOTES)):
        url = f"{CWA_BASE}/{cwa}/amazon-cloudwatch-agent.deb"
        tried.append(url)
        try:
            deb = fetch(url)
            break
        except FetchError:
            continue
    if deb is None:
        raise SystemExit("STOP: no CloudWatch agent package found at: " + ", ".join(tried or ["(no version discovered)"]))
    add("CWAGENT", f"CloudWatch agent {cwa} ubuntu amd64", cwa, url, "cwagent.deb", sha256_bytes(deb), "FIRST-USE: repeat on a second machine")

    # Docker Engine static tarball: first-use measurement.
    docker = pick_docker(fetch(DOCKER_INDEX).decode())
    url = f"{DOCKER_INDEX}docker-{docker}.tgz"
    add("DOCKER", f"Docker Engine {docker} static x86_64", docker, url, "docker.tgz", sha256_bytes(fetch(url)), "FIRST-USE: repeat on a second machine")

    # Docker Compose: the release publishes a .sha256 file next to the binary.
    import json

    release = json.loads(fetch(COMPOSE_API).decode())
    tag = release["tag_name"]
    base = f"https://github.com/docker/compose/releases/download/{tag}/docker-compose-linux-x86_64"
    vendor = parse_shasums(fetch(base + ".sha256").decode())
    expect = vendor.get("docker-compose-linux-x86_64")
    got = sha256_bytes(fetch(base))
    if not expect or got != expect:
        raise SystemExit("STOP: the Compose download does not match the vendor checksum")
    add("COMPOSE", f"Docker Compose {tag} linux x86_64 (vendor .sha256)", tag.lstrip("v"), base, "docker-compose", got, "vendor checksum confirmed")

    # Offline package bundle from one Ubuntu snapshot timestamp.
    packages: dict[str, dict] = {}
    for suite in SUITES:
        for component in COMPONENTS:
            url = f"{SNAPSHOT}/{args.snapshot}/dists/{suite}/{component}/binary-amd64/Packages.xz"
            try:
                text = lzma.decompress(fetch(url)).decode("utf-8", "replace")
            except Exception:  # noqa: BLE001 - a component may be absent for a suite
                continue
            for name, record in parse_packages(text).items():
                if name not in packages or deb_version_key(record["Version"]) > deb_version_key(packages[name]["Version"]):
                    packages[name] = record
    if "git" not in packages:
        raise SystemExit("STOP: git was not found in the snapshot index")
    for name in closure(packages, WANTED_DEBS, ASSUMED_PRIORITIES):
        record = packages[name]
        url = f"{SNAPSHOT}/{args.snapshot}/{record['Filename']}"
        data = fetch(url)
        if sha256_bytes(data) != record["SHA256"]:
            raise SystemExit(f"STOP: {name} does not match the snapshot Packages index")
        key = "DEB_" + re.sub(r"[^A-Z0-9]", "_", name.upper())
        add(key, f"Ubuntu package {name} {record['Version']} (snapshot index checksum)", record["Version"], url, f"deb-{name}.deb", record["SHA256"], "index checksum confirmed")

    manifest = render_manifest(entries, args.snapshot)
    if args.out:
        Path(args.out).write_text(manifest)
    else:
        sys.stdout.write(manifest)
    sys.stderr.write("\nPROVENANCE (review before committing)\n")
    for name, version, basis in provenance:
        sys.stderr.write(f"  {name:<28} {version:<24} {basis}\n")
    sys.stderr.write("\nFIRST-USE hashes must be repeated on a second machine and compared before the pins are approved.\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except FetchError as error:
        sys.stderr.write(f"STOP: download failed: {error}\n")
        sys.exit(2)
