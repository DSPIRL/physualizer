"""
Build and check the release of the provider, as the Music Assistant community catalog takes it.

The catalog installs the provider folder from the GitHub archive of the tagged commit, so a release
is a commit off main that adds the built web app, the licence and the third-party notices to the
folder. This script assembles that folder from the files git tracks plus the build, and checks it:

    uv run python scripts/release.py build dist
    uv run python scripts/release.py check dist/physualizer-0.1.0/providers/physualizer
    uv run python scripts/release.py version --tag v0.1.0
"""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tomllib
import zipfile
from html.parser import HTMLParser
from pathlib import Path

REPOSITORY = Path(__file__).parents[1]
DOMAIN = "physualizer"
FOLDER = Path("providers") / DOMAIN
EXTRAS = ("LICENSE", "THIRD_PARTY_NOTICES.txt")
VERSION = re.compile(r"\d+\.\d+\.\d+")
TAG = re.compile(r"v?(\d+\.\d+\.\d+)")
TYPES = {"music", "player", "metadata", "plugin", "audio_analysis", "auth"}
STAGES = {"alpha", "beta", "stable", "experimental", "unmaintained", "deprecated"}
SERVER_FILLED = {"tier", "icon_images", "has_setup_flow", "version"}
CODEOWNER = re.compile(r"@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})")
MAX_MANIFEST_BYTES = 16 * 1024
MAX_CODEOWNERS = 10
MAX_REQUIREMENTS = 50
MAX_FOLDER_BYTES = 100 * 1024 * 1024
BINARY = {".woff2", ".png", ".jpg", ".webp", ".ico"}
PAGES = ("index.html", "studio.html", "page.html")
INLINE_PAGES = ("page.html",)
FORBIDDEN_NAMES = re.compile(
    r"(^|/)(\.data|\.env[^/]*|\.git|\.DS_Store|\._[^/]*|node_modules|__pycache__)(/|$)"
)
FORBIDDEN_SUFFIXES = {".map", ".pyc", ".pyo", ".pem", ".key", ".p12", ".log", ".db", ".sqlite"}
SECRETS = re.compile(
    rb"gh[pousr]_[A-Za-z0-9]{30,}"
    rb"|github_pat_[A-Za-z0-9_]{30,}"
    rb"|glpat-[A-Za-z0-9_-]{20,}"
    rb"|xox[abprs]-[A-Za-z0-9-]{10,}"
    rb"|AKIA[0-9A-Z]{16}"
    rb"|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}"
    rb"|-----BEGIN [A-Z ]*PRIVATE KEY-----"
)


class _References(HTMLParser):
    """Collect the addresses an HTML page loads, and whether it loads scripts or styles by file."""

    def __init__(self) -> None:
        super().__init__()
        self.references: list[str] = []
        self.external: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Record src and href of the tag."""
        values = dict(attrs)
        for name in ("src", "href"):
            value = values.get(name)
            if not value:
                continue
            self.references.append(value)
            if tag == "script" or (
                tag == "link" and values.get("rel") in {"stylesheet", "modulepreload"}
            ):
                self.external.append(value)


def project_version() -> str:
    """Return the version in pyproject.toml, which every release tag must name."""
    with (REPOSITORY / "pyproject.toml").open("rb") as file:
        return str(tomllib.load(file)["project"]["version"])


def content_hash(folder: Path) -> str:
    """
    Return the content hash the catalog records for a provider folder.

    :param folder: The provider folder.
    """
    lines = []
    for path in sorted(folder.rglob("*")):
        relative = path.relative_to(folder).as_posix()
        if not path.is_file() or "__pycache__" in path.parts or path.suffix == ".pyc":
            continue
        lines.append(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {relative}\n")
    return hashlib.sha256("".join(sorted(lines)).encode()).hexdigest()


def tracked_files() -> list[Path]:
    """Return the files of the provider folder that git tracks, relative to the folder."""
    output = subprocess.run(  # noqa: S603 - fixed arguments
        ["git", "ls-files", "-z", "--", FOLDER.as_posix()],  # noqa: S607 - git from the PATH
        cwd=REPOSITORY,
        check=True,
        capture_output=True,
    ).stdout
    names = [name for name in output.decode().split("\0") if name]
    return [Path(name).relative_to(FOLDER) for name in names]


def build(out: Path) -> Path:
    """
    Assemble the release into out and return the provider folder in it.

    :param out: The folder to write the release to; it is emptied first.
    """
    version = project_version()
    www = REPOSITORY / FOLDER / "www"
    if not (www / "index.html").is_file():
        msg = f"{www} has no index.html; run mise run web:build first"
        raise SystemExit(msg)
    root = out / f"{DOMAIN}-{version}"
    if out.exists():
        shutil.rmtree(out)
    target = root / FOLDER
    target.mkdir(parents=True)
    for relative in tracked_files():
        if relative.parts[0] == "www":
            continue
        (target / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(REPOSITORY / FOLDER / relative, target / relative)
    shutil.copytree(www, target / "www")
    for name in EXTRAS:
        shutil.copy2(REPOSITORY / name, target / name)
    archive = out / f"{DOMAIN}-{version}.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for path in sorted(target.rglob("*")):
            if path.is_file():
                bundle.write(path, Path(DOMAIN) / path.relative_to(target))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (out / "SHA256SUMS.txt").write_text(
        f"{digest}  {archive.name}\n{content_hash(target)}  content hash of {FOLDER.as_posix()}\n",
        encoding="utf-8",
    )
    return target


def _check_manifest(folder: Path, problems: list[str]) -> None:
    """
    Check the manifest against what the catalog and the server accept.

    :param folder: The provider folder.
    :param problems: The list to add problems to.
    """
    path = folder / "manifest.json"
    if not path.is_file():
        problems.append("manifest.json is missing")
        return
    raw = path.read_bytes()
    if len(raw) > MAX_MANIFEST_BYTES:
        problems.append(f"manifest.json is {len(raw)} bytes, more than {MAX_MANIFEST_BYTES}")
    try:
        manifest = json.loads(raw)
    except ValueError as error:
        problems.append(f"manifest.json is not JSON: {error}")
        return
    required = ("type", "domain", "name", "description", "codeowners")
    problems.extend(f"manifest.json has no {key}" for key in required if not manifest.get(key))
    if manifest.get("domain") != folder.name:
        problems.append(
            f"the domain {manifest.get('domain')!r} is not the folder name {folder.name!r}"
        )
    if manifest.get("type") not in TYPES:
        problems.append(f"the type {manifest.get('type')!r} is not one of {sorted(TYPES)}")
    if manifest.get("stage", "stable") not in STAGES:
        problems.append(f"the stage {manifest.get('stage')!r} is not one of {sorted(STAGES)}")
    codeowners = manifest.get("codeowners") or []
    if len(codeowners) > MAX_CODEOWNERS or not all(CODEOWNER.fullmatch(str(o)) for o in codeowners):
        problems.append(f"the codeowners {codeowners} are not 1 to 10 GitHub handles with @")
    if len(manifest.get("requirements") or []) > MAX_REQUIREMENTS:
        problems.append(f"more than {MAX_REQUIREMENTS} requirements")
    if not str(manifest.get("documentation", "")).startswith("https://github.com/"):
        problems.append("the documentation is not an address on github.com")
    problems.extend(
        f"manifest.json sets {key}, which the server or the release tag fills in"
        for key in sorted(SERVER_FILLED & manifest.keys())
    )


def _check_files(folder: Path, problems: list[str], warnings: list[str]) -> None:
    """
    Check the files of the folder for secrets, data, source maps and what the catalog refuses.

    :param folder: The provider folder.
    :param problems: The list to add problems to.
    :param warnings: The list to add warnings to.
    """
    total = 0
    for path in sorted(folder.rglob("*")):
        relative = path.relative_to(folder).as_posix()
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            problems.append(f"{relative} is a link or a special file, which the catalog refuses")
            continue
        if FORBIDDEN_NAMES.search(relative) or path.suffix in FORBIDDEN_SUFFIXES:
            problems.append(f"{relative} does not belong in a release")
        if path.is_dir():
            continue
        data = path.read_bytes()
        total += len(data)
        if path.suffix in BINARY:
            warnings.append(f"{relative} is binary; the catalog reviews such a release by hand")
            continue
        try:
            data.decode("utf-8")
        except UnicodeDecodeError:
            problems.append(f"{relative} is not UTF-8 text")
        if SECRETS.search(data):
            problems.append(f"{relative} holds what looks like a token or a key")
    if total > MAX_FOLDER_BYTES:
        problems.append(f"the folder holds {total} bytes, more than {MAX_FOLDER_BYTES}")


def _check_www(folder: Path, problems: list[str]) -> None:
    """
    Check that the web app is built and that its pages load only files it ships.

    :param folder: The provider folder.
    :param problems: The list to add problems to.
    """
    www = folder / "www"
    for page in PAGES:
        path = www / page
        if not path.is_file():
            problems.append(f"www/{page} is missing")
            continue
        parser = _References()
        parser.feed(path.read_text(encoding="utf-8"))
        for reference in parser.references:
            if re.match(r"[a-z]+:|//", reference):
                if not reference.startswith(("data:", "blob:", "https:")):
                    problems.append(f"www/{page} loads {reference}")
                continue
            target = (path.parent / reference.split("?")[0].split("#")[0]).resolve()
            if not target.is_relative_to(www.resolve()) or not target.is_file():
                problems.append(f"www/{page} loads {reference}, which the release does not hold")
        if parser.external and page in INLINE_PAGES:
            problems.append(
                f"www/{page} loads {len(parser.external)} scripts or styles by file; "
                "the provider frame needs them inline"
            )
    problems.extend(f"{name} is missing" for name in EXTRAS if not (folder / name).is_file())


def check(folder: Path) -> int:
    """
    Check a release folder, print what is wrong and return the exit code.

    :param folder: The provider folder of the release.
    """
    problems: list[str] = []
    warnings: list[str] = []
    _check_manifest(folder, problems)
    _check_files(folder, problems, warnings)
    _check_www(folder, problems)
    for warning in warnings:
        print(f"warning: {warning}")
    for problem in problems:
        print(f"error: {problem}")
    if problems:
        return 1
    print(f"{folder} is a valid release, content hash {content_hash(folder)}")
    return 0


def version(tag: str | None) -> int:
    """
    Print the version, and check that a release tag names it.

    :param tag: The release tag, such as v0.1.0, or None.
    """
    current = project_version()
    if not VERSION.fullmatch(current):
        print(f"the version {current!r} in pyproject.toml is not MAJOR.MINOR.PATCH")
        return 1
    if tag is not None:
        match = TAG.fullmatch(tag)
        if match is None or match.group(1) != current:
            print(f"the tag {tag!r} does not name the version {current} in pyproject.toml")
            return 1
    print(current)
    return 0


def main() -> int:
    """Run the command given on the command line and return the exit code."""
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawTextHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("build").add_argument("out", type=Path)
    commands.add_parser("check").add_argument("folder", type=Path)
    commands.add_parser("version").add_argument("--tag")
    arguments = parser.parse_args()
    if arguments.command == "build":
        print(build(arguments.out))
        return 0
    if arguments.command == "check":
        return check(arguments.folder)
    return version(arguments.tag)


if __name__ == "__main__":
    sys.exit(main())
