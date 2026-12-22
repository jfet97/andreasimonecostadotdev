#!/usr/bin/env python3
"""Asks the registry whether an image changed, so that a server pulls only what is new.

Install it by hand as /usr/local/sbin/image-update. A pull writes to the disk even when nothing changed; this
question does not. It uses the registry login that Docker has, and sends it to that registry only.
"""
import argparse
import http.client
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PIPE = subprocess.PIPE
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
# the digest of a tag is the one of its index when it has one, as Docker records it for a pull
MANIFESTS = ", ".join((
    "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json",
))
UP = ("up", "-d", "--no-build", "--wait", "--wait-timeout", "75")
# the time for all questions together: the update services share a lock, and one must not hold up the other
PATIENCE = 30
# a repair downloads again, so a service that keeps failing tries it at most this often
REPAIR = 30 * 60
# what Compose says about a container that it did not leave as it was
ACTED = re.compile(r"\b(Created|Recreated|Started|Restarted)\b")


class Fail(Exception):
    """A problem that one line explains."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        # another address must not get the login
        return None


def request(url, method="GET", **headers):
    call = urllib.request.Request(url, headers=headers, method=method)
    with urllib.request.build_opener(NoRedirect()).open(call, timeout=10) as response:
        return response.headers, response.read(1 << 20)


def split(image):
    """The registry, the repository and the tag of an image name."""
    registry, slash, rest = image.partition("/")
    if not slash or not (registry == "localhost" or "." in registry or ":" in registry):
        raise Fail(f"{image} does not name its registry")
    repository, _, tag = rest.partition(":")
    return registry, repository, tag or "latest"


def base(registry):
    """The address of a registry: without encryption on this machine only, as Docker does it."""
    host = urllib.parse.urlsplit(f"//{registry}").hostname
    return f"{'http' if host in ('localhost', '127.0.0.1') else 'https'}://{registry}"


def login(registry):
    """The login that "docker login" stored for a registry, or None."""
    folder = os.environ.get("DOCKER_CONFIG") or Path.home() / ".docker"
    try:
        config = json.loads((Path(folder) / "config.json").read_text())
    except FileNotFoundError:
        return None
    return config.get("auths", {}).get(registry, {}).get("auth")


def token(registry, repository, challenge):
    """A token to read one repository, from the place that the registry names."""
    scheme, _, rest = (challenge or "").partition(" ")
    fields = dict(re.findall(r'(\w+)="([^"]*)"', rest))
    realm = fields.get("realm", "")
    if scheme.lower() != "bearer" or not realm.startswith(f"{base(registry)}/"):
        raise Fail(f"{registry} asks for a login in a way that this tool does not know")
    query = urllib.parse.urlencode({"service": fields.get("service", ""), "scope": f"repository:{repository}:pull"})
    stored = login(registry)
    headers = {"Authorization": f"Basic {stored}"} if stored else {}
    answer = json.loads(request(f"{realm}?{query}", **headers)[1])
    return answer.get("token") or answer["access_token"]


def published(image):
    """The digest that the registry has for the tag of an image. It downloads nothing."""
    registry, repository, tag = split(image)
    url = f"{base(registry)}/v2/{repository}/manifests/{tag}"
    try:
        try:
            headers, _ = request(url, "HEAD", Accept=MANIFESTS)
        except urllib.error.HTTPError as error:
            if error.code != 401:
                raise
            bearer = token(registry, repository, error.headers.get("WWW-Authenticate"))
            headers, _ = request(url, "HEAD", Accept=MANIFESTS, Authorization=f"Bearer {bearer}")
    except urllib.error.HTTPError as error:
        wait = error.headers.get("Retry-After")
        again = f", retry after {wait}" if wait else ""
        raise Fail(f"{registry} answered {error.code} for {image}{again}") from None
    except urllib.error.URLError as error:
        raise Fail(f"cannot ask {registry} about {image}: {error.reason}") from None
    except (OSError, http.client.HTTPException) as error:
        raise Fail(f"cannot ask {registry} about {image}: {error or type(error).__name__}") from None
    except (ValueError, KeyError, AttributeError):
        raise Fail(f"{registry} gave no usable token for {image}") from None
    digest = headers.get("Docker-Content-Digest") or ""
    if not DIGEST.fullmatch(digest):
        raise Fail(f"{registry} gave no digest for {image}")
    return digest


def pulled(image):
    """The digests under which this server pulled an image; none when it does not have it."""
    found = subprocess.run(
        ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", image],
        stdout=PIPE, stderr=subprocess.DEVNULL, text=True)
    names = json.loads(found.stdout) if not found.returncode else []
    return {name.rpartition("@")[2] for name in names or []}


def ask(images):
    """The digest that the registry has for each image."""
    def late(*_):
        raise Fail(f"no answer about {', '.join(images)} in {PATIENCE} seconds")

    signal.signal(signal.SIGALRM, late)
    signal.alarm(PATIENCE)
    try:
        return {image: published(image) for image in images}
    finally:
        signal.alarm(0)


def repair_is_due():
    """Whether a service may download an image again that it already has. A run by hand always may."""
    folder = os.environ.get("RUNTIME_DIRECTORY")
    if not folder:
        return True
    # this clock ignores corrections of the time, and starts again with the files of /run
    stamp, now = Path(folder) / "repair", time.monotonic()
    try:
        if now - float(stamp.read_text()) < REPAIR:
            return False
    except (FileNotFoundError, ValueError):
        pass
    stamp.write_text(str(now))
    return True


def compose(options):
    """Updates a Compose project: pulls when a tag moved, and starts what does not run."""
    def run(*args, quiet=False):
        """Quiet hides what Compose says, unless it failed or had to act."""
        output = PIPE if args[0] == "config" else subprocess.DEVNULL if quiet else None
        result = subprocess.run(
            ["docker", "compose", *options.args, *args, *options.service], stdout=output, stderr=PIPE, text=True)
        if result.returncode or not quiet or ACTED.search(result.stderr):
            sys.stderr.write(result.stderr)
        if result.returncode:
            reason = result.stderr.strip().rpartition("\n")[2].strip()
            raise Fail(f"docker compose {args[0]} failed: {reason or 'it gave no reason'}")
        return result.stdout

    # an image with a digest never changes, and "up" fetches it when it is missing
    images = sorted({name for name in run("config", "--images", quiet=True).split() if "@" not in name})
    new = images
    if not options.force:
        try:
            # every tag is asked for before anything changes
            new = [image for image, digest in ask(images).items() if digest not in pulled(image)]
        except Fail as error:
            # a registry that does not answer is no reason to leave a container down
            try:
                run(*UP, "--pull", "never", quiet=True)
            except Fail as other:
                raise Fail(f"{error}; {other}") from None
            raise
        if not new:
            # nearly every run ends here
            try:
                run(*UP, quiet=True)
                return
            except Fail:
                # a pull that was cut off, for example by a power loss, can leave a damaged image
                if not repair_is_due():
                    raise
    print(f"image-update: pulling {', '.join(new or images)}")
    run("pull")
    run(*UP)
    if options.prune_title:
        label = f"label=org.opencontainers.image.title={options.prune_title}"
        subprocess.run(["docker", "image", "prune", "--force", "--filter", label], check=True)


def main():
    parser = argparse.ArgumentParser(prog="image-update", description="Pulls an image only when its tag moved.")
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    commands.add_parser("digest", help="print the digest that the registry has for a tag").add_argument("image")
    project = commands.add_parser("compose", help="update a Compose project")
    project.add_argument("--force", action="store_true", help="pull without asking")
    project.add_argument("--service", action="append", default=[], help="only this service; can repeat")
    project.add_argument("--prune-title", metavar="TITLE", help="remove replaced images that have this title label")
    project.add_argument("args", nargs="+", metavar="ARG", help="after --, the options of docker compose")
    options = parser.parse_args()
    if options.command == "digest":
        print(ask([options.image])[options.image])
    else:
        compose(options)


if __name__ == "__main__":
    # what Docker writes goes to the same place, so keep the order
    sys.stdout.reconfigure(line_buffering=True)
    try:
        main()
    except (Fail, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"image-update: {error}")
